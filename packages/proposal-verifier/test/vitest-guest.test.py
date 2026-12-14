"""Guest validation and optional Linux systemd/bubblewrap qualification.

Set IH_NEO_VITEST_GUEST_QA to a scratch directory, IH_NEO_VITEST_GUEST_NODE
to a Linux Node runtime, and IH_NEO_VITEST_GUEST_INSTALL to a prepared pnpm
fixture with Vitest installed at the root.
"""

import base64
import hashlib
from importlib.util import module_from_spec, spec_from_file_location
import sys
sys.dont_write_bytecode = True
import io
import json
import os
from pathlib import Path
import selectors
import stat
import subprocess
import tarfile
import tempfile
import time
import unittest
from unittest.mock import Mock, patch
import uuid

GUEST = Path(__file__).resolve().parents[1] / "src" / "vitest-guest.py"
spec = spec_from_file_location("vitest_guest", GUEST)
guest = module_from_spec(spec)
if os.name == "posix":
    spec.loader.exec_module(guest)
else:
    # Unit cases on Windows never call the POSIX-only child limits.
    with patch.dict(sys.modules, {"resource": object()}):
        spec.loader.exec_module(guest)


def archive_file(archive, name, data, mode=0o644):
    entry = tarfile.TarInfo(name)
    entry.size, entry.mode = len(data), mode
    archive.addfile(entry, io.BytesIO(data))


def archive_link(archive, name, target, kind=tarfile.SYMTYPE):
    entry = tarfile.TarInfo(name)
    entry.type, entry.linkname = kind, target
    archive.addfile(entry)


def descriptor(file):
    with file.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    return {"file": str(file), "bytes": file.stat().st_size, "sha256": digest}


def noop():
    pass


class ArchiveTests(unittest.TestCase):
    def setUp(self):
        # Standalone validation uses the supplied QA directory when configured.
        self.temp = tempfile.TemporaryDirectory(dir=os.getenv("IH_NEO_VITEST_GUEST_QA"))
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.workspace = self.root / "workspace"
        self.workspace.mkdir()
        self.staged = guest.Workspace(self.workspace, noop)
        self.source = self.root / "source.tar"
        self.deps = self.root / "deps.tar"

    def test_pax_paths_ustar_links_and_executable_mode(self):
        long_path = "packages/linked/" + "a" * 121
        with tarfile.open(self.source, "w", format=tarfile.PAX_FORMAT, pax_headers={"comment": "revision"}) as archive:
            archive_file(archive, "package.json", b"{}")
            archive_file(archive, "packages/linked/package.json", b"{}")
            archive_file(archive, long_path, b"fixture", mode=0o755)
        self.staged.stage_archive(descriptor(self.source), dependencies=False)
        with tarfile.open(self.deps, "w", format=tarfile.USTAR_FORMAT) as archive:
            archive_link(archive, "node_modules/linked", "../packages/linked")
            archive_link(archive, "packages/linked/node_modules/alias", "../../../node_modules/linked")
        self.staged.stage_archive(descriptor(self.deps), dependencies=True)
        self.assertFalse((self.workspace / "node_modules/linked").is_symlink())
        self.staged.finish_links()
        linked_file = self.workspace / "packages/linked/node_modules/alias" / Path(long_path).name
        self.assertEqual(linked_file.read_bytes(), b"fixture")
        self.assertTrue(linked_file.stat().st_mode & stat.S_IXUSR)

    def test_deep_pax_path_and_link_target(self):
        filename = "packages/" + "/".join(["dir"] * 80) + "/deep.txt"
        with tarfile.open(self.source, "w", format=tarfile.PAX_FORMAT) as archive:
            archive_file(archive, filename, b"deep fixture")
        self.staged.stage_archive(descriptor(self.source), dependencies=False)
        with tarfile.open(self.deps, "w", format=tarfile.PAX_FORMAT) as archive:
            archive_link(archive, "node_modules/deep.txt", "../" + filename)
        self.staged.stage_archive(descriptor(self.deps), dependencies=True)
        self.staged.finish_links()
        self.assertEqual((self.workspace / "node_modules/deep.txt").read_bytes(), b"deep fixture")

    def test_archive_conflict_and_special_entries(self):
        with tarfile.open(self.source, "w", format=tarfile.USTAR_FORMAT) as archive:
            archive_file(archive, "package.json", b"{}")
            archive_file(archive, "node_modules/tracked", b"tracked")
        self.staged.stage_archive(descriptor(self.source), dependencies=False)
        with tarfile.open(self.deps, "w", format=tarfile.USTAR_FORMAT) as archive:
            archive_file(archive, "node_modules/tracked", b"dependency")
        with self.assertRaisesRegex(ValueError, "VERIFY_DEPENDENCY_COLLISION"):
            self.staged.stage_archive(descriptor(self.deps), dependencies=True)
        self.assertEqual((self.workspace / "node_modules/tracked").read_bytes(), b"tracked")
        with tarfile.open(self.deps, "w", format=tarfile.USTAR_FORMAT) as archive:
            archive_link(archive, "node_modules/hardlink", "node_modules/tracked", kind=tarfile.LNKTYPE)
        with self.assertRaisesRegex(ValueError, "VERIFY_ARCHIVE_MEMBER_TYPE"):
            self.staged.stage_archive(descriptor(self.deps), dependencies=True)

    def test_duplicate_members_and_partial_tar_tail(self):
        with tarfile.open(self.source, "w", format=tarfile.PAX_FORMAT) as archive:
            archive_file(archive, "package.json", b"{}")
            archive_file(archive, "./package.json", b"{}")
        with self.assertRaisesRegex(ValueError, "VERIFY_ARCHIVE_DUPLICATE"):
            self.staged.stage_archive(descriptor(self.source), dependencies=False)
        with tarfile.open(self.deps, "w", format=tarfile.USTAR_FORMAT) as archive:
            archive_file(archive, "node_modules/one", b"dependency")
        self.deps.write_bytes(self.deps.read_bytes()[:1536])
        with self.assertRaisesRegex(ValueError, "VERIFY_ARCHIVE_TRUNCATED"):
            self.staged.stage_archive(descriptor(self.deps), dependencies=True)

    def test_dependency_scope_and_missing_link_target(self):
        with tarfile.open(self.source, "w", format=tarfile.USTAR_FORMAT) as archive:
            archive_file(archive, "package.json", b"{}")
        self.staged.stage_archive(descriptor(self.source), dependencies=False)
        with tarfile.open(self.deps, "w", format=tarfile.USTAR_FORMAT) as archive:
            archive_file(archive, "packages/absent/node_modules/one", b"dependency")
        with self.assertRaisesRegex(ValueError, "VERIFY_DEPENDENCY_PATH"):
            self.staged.stage_archive(descriptor(self.deps), dependencies=True)
        with tarfile.open(self.deps, "w", format=tarfile.USTAR_FORMAT) as archive:
            archive_link(archive, "node_modules/one", "missing")
        self.staged.stage_archive(descriptor(self.deps), dependencies=True)
        with self.assertRaisesRegex(ValueError, "VERIFY_DEPENDENCY_LINK"):
            self.staged.finish_links()
        self.assertFalse((self.workspace / "node_modules/one").is_symlink())

    def test_private_runtime_copy_checks_size_and_digest(self):
        runtime = self.root / "runtime"
        runtime.write_bytes(b"runtime")
        with patch.object(guest, "MAX_RUNTIME", 6):
            with self.assertRaisesRegex(ValueError, "VERIFY_IMAGE_SIZE_MISMATCH"):
                guest.copy_verified_runtime(runtime, self.root / "size", "0" * 64, noop)
        with self.assertRaisesRegex(ValueError, "VERIFY_IMAGE_DIGEST_MISMATCH"):
            guest.copy_verified_runtime(runtime, self.root / "sha", "0" * 64, noop)

    def test_archive_size_and_digest_are_required_before_parsing(self):
        with tarfile.open(self.source, "w", format=tarfile.USTAR_FORMAT) as archive:
            archive_file(archive, "fixture.txt", b"a regular fixture")
        image = descriptor(self.source)
        with self.assertRaisesRegex(ValueError, "VERIFY_IMAGE_SIZE_MISMATCH"):
            self.staged.stage_archive({**image, "bytes": image["bytes"] - 512}, dependencies=False)
        with self.assertRaisesRegex(ValueError, "VERIFY_IMAGE_DIGEST_MISMATCH"):
            self.staged.stage_archive({**image, "sha256": "0" * 64}, dependencies=False)
        self.assertEqual(list(self.workspace.iterdir()), [])

    def test_extraction_rechecks_the_full_digest_from_one_open_archive(self):
        with tarfile.open(self.source, "w", format=tarfile.USTAR_FORMAT) as archive:
            archive_file(archive, "fixture.txt", b"a regular fixture")
        image = descriptor(self.source)
        with patch.object(guest, "open_regular", wraps=guest.open_regular) as opener:
            self.staged.stage_archive(image, dependencies=False)
        self.assertEqual(opener.call_count, 1)
        self.assertEqual((self.workspace / "fixture.txt").read_bytes(), b"a regular fixture")
        self.assertEqual({path.name for path in self.root.iterdir()}, {"source.tar", "workspace"})
        self.assertEqual(descriptor(self.source), image)

    def test_second_digest_uses_the_bytes_returned_to_extraction(self):
        with tarfile.open(self.source, "w", format=tarfile.USTAR_FORMAT) as archive:
            archive_file(archive, "fixture.txt", b"first")
        image = descriptor(self.source)
        other = io.BytesIO()
        with tarfile.open(fileobj=other, mode="w", format=tarfile.USTAR_FORMAT) as archive:
            archive_file(archive, "fixture.txt", b"other")
        self.assertEqual(len(other.getvalue()), image["bytes"])
        other.seek(0)
        # Fault-inject a second, benign byte stream while retaining the real
        # descriptor for the preflight, metadata, and rewind checks.
        with (
            self.source.open("rb") as stream,
            patch.object(guest, "open_regular", return_value=stream),
            patch.object(stream, "read", side_effect=other.read),
        ):
            with self.assertRaisesRegex(ValueError, "VERIFY_IMAGE_DIGEST_MISMATCH"):
                self.staged.stage_archive(image, dependencies=False)
        self.assertEqual(descriptor(self.source), image)
        self.assertNotIn(("fixture.txt",), self.staged.source)

    def test_archive_identity_is_bound_to_the_selected_file(self):
        self.source.write_bytes(b"fixture")
        self.deps.write_bytes(b"fixture")
        with self.source.open("rb") as stream:
            fd = stream.fileno()
            identity = guest.archive_identity(os.fstat(fd))
            guest.verify_archive_identity(self.source, fd, identity)
            with self.assertRaisesRegex(ValueError, "VERIFY_IMAGE_CHANGED"):
                guest.verify_archive_identity(self.deps, fd, identity)

    def test_archive_eof_is_required_even_for_an_exact_prefix_digest(self):
        raw = b"fixture"
        reader = guest.ArchiveRead(io.BytesIO(raw).read, {
            "bytes": len(raw), "sha256": hashlib.sha256(raw).hexdigest(),
        })
        self.assertEqual(reader.read(len(raw)), raw)
        self.assertEqual(reader.read(0), b"")
        with self.assertRaisesRegex(ValueError, "VERIFY_IMAGE_SIZE_MISMATCH"):
            reader.verify()
        self.assertEqual(reader.read(1), b"")
        reader.verify()

    def test_compressed_archive_is_refused_after_preflight(self):
        with tarfile.open(self.source, "w:gz", format=tarfile.PAX_FORMAT) as archive:
            archive_file(archive, "package.json", b"{}")
        with self.assertRaisesRegex(ValueError, "VERIFY_ARCHIVE_(FORMAT|TRUNCATED)"):
            self.staged.stage_archive(descriptor(self.source), dependencies=False)

    def test_bin_is_selected_from_its_nearest_staged_package(self):
        with tarfile.open(self.source, "w", format=tarfile.USTAR_FORMAT) as archive:
            archive_file(archive, "package.json", b"{}")
            archive_file(archive, "packages/selected/package.json", b"{}")
        self.staged.stage_archive(descriptor(self.source), dependencies=False)
        manifest = b'{"name":"vitest","version":"3.2.7","bin":{"vitest":"./vitest.mjs"}}'
        with tarfile.open(self.deps, "w", format=tarfile.USTAR_FORMAT) as archive:
            for base in ("node_modules/vitest", "packages/selected/node_modules/vitest"):
                archive_file(archive, base + "/package.json", manifest)
                archive_file(archive, base + "/vitest.mjs", b"")
        self.staged.stage_archive(descriptor(self.deps), dependencies=True)
        request = {"packageDir": "packages/selected", "config": None, "vitestVersion": "3.2.7",
                   "entry": "node_modules/vitest/vitest.mjs"}
        with self.assertRaisesRegex(ValueError, "VERIFY_VITEST_BIN"):
            self.staged.verified_bin(request)
        request["entry"] = "packages/selected/" + request["entry"]
        self.assertEqual(self.staged.verified_bin(request), "/workspace/" + request["entry"])


class RuntimeTests(unittest.TestCase):
    packet = {"recipe": guest.PROBE, "runtime": "/external/node",
              "runtimeSha256": "a" * 64, "runId": "b" * 64}

    @staticmethod
    def response(challenge="fresh", *, platform="linux", arch="x64", version="24.22.3", modules="137", libc="glibc"):
        facts = [platform, arch, version, modules, libc]
        proof = hashlib.sha256("\n".join([challenge, *facts]).encode()).hexdigest()
        return json.dumps([*facts, proof]).encode()

    def test_probe_rejects_project_inputs_and_overrides(self):
        guest.validate_request(self.packet)
        for field in ("workspace", "source", "dependencies", "config", "allowedLibc", "args", "runtimeProfile"):
            with self.subTest(field=field), self.assertRaisesRegex(ValueError, "VERIFY_PACKET_INVALID"):
                guest.validate_request({**self.packet, field: {}})

    def test_probe_drains_owner_stop_eof_and_deadline_without_test_events(self):
        def readable(fd, name, file=None):
            return selectors.SelectorKey(file or fd, fd, selectors.EVENT_READ, name), selectors.EVENT_READ

        for control, reason in ((b"stop\n", "stopped"), (b"", "stopped"), (None, "timeout")):
            watch = Mock()
            owner = guest.Owner(None, watch)
            process = Mock(pid=41, returncode=-9)
            process.wait.return_value = -9
            scope = Mock()
            scope.peers.side_effect = [{41, 42}, set()]
            streams = {name: guest.ProbeStream() for name in ("stdout", "stderr")}

            def events():
                if control is None:
                    owner.deadline = 0
                    yield []
                else:
                    yield [readable(0, "owner")]
                yield [readable(5, "exit"), readable(6, "stdout", process.stdout),
                       readable(7, "stderr", process.stderr)]

            pending = events()
            watch.select.side_effect = lambda wait: next(pending) if wait else []
            with (self.subTest(control=control),
                  patch.object(guest.subprocess, "Popen", return_value=process),
                  patch.object(guest.os, "pidfd_open", return_value=5, create=True),
                  patch.object(guest.os, "read", side_effect=lambda fd, _: control if fd == 0 else b""),
                  patch.object(guest.os, "close") as close,
                  patch.object(guest, "send") as send):
                result = guest.run(scope, owner, self.packet["runId"], [guest.BWRAP], streams, runtime_profile=None)
                self.assertEqual(result, (reason, -9))
                self.assertTrue(all(stream.eof for stream in streams.values()))
                scope.stop.assert_called_once_with({41, 42})
                scope.cleanup.assert_called_once_with(process)
                process.stdout.close.assert_called_once()
                process.stderr.close.assert_called_once()
                close.assert_called_once_with(5)
                send.assert_not_called()

    def test_rejects_banner_replay_and_inconsistent_facts(self):
        data = self.response("fresh")
        invalid = [b"v24.22.3\n", b"\xff", data + b"{}", self.response("old"), self.response(arch="arm64"),
                   self.response(platform="win32"), self.response(version="v24.22.3"), self.response(modules="0"),
                   self.response(libc="gnu"), data.replace(b'"137"', b'"127"')]
        for reply in invalid:
            with self.subTest(reply=reply), self.assertRaisesRegex(ValueError, "VERIFY_RUNTIME_PROBE_FAILED"):
                guest.runtime_profile(reply, "fresh", "x64", "a" * 64)

    def test_probe_mounts_only_its_private_node_and_runtime_support(self):
        header = b"\x7fELF\x02\x01\x01" + bytes(9) + b"\x03\x00\x3e\x00"
        directory = Path("/private")
        owner = Mock()

        def run(_scope, _owner, _id, args, streams, *, runtime_profile):
            self.assertIsNone(runtime_profile)
            self.assertEqual(args[0], guest.BWRAP)
            self.assertIn("--unshare-all", args)
            self.assertIn("--clearenv", args)
            self.assertNotIn("--bind", args)
            self.assertNotIn("/workspace", args)
            self.assertNotIn(self.packet["runtime"], args)
            self.assertEqual(args[args.index("/tools/node") - 2:args.index("/tools/node")],
                             ["--ro-bind", str(directory / "node")])
            self.assertEqual(args[-5:-1], ["--", "/tools/node", "--eval", guest.NODE_PROBE])
            streams["stdout"].data.extend(self.response(args[-1], libc=libc))
            streams["stdout"].total = len(streams["stdout"].data)
            return "natural-exit", 0

        for libc, allowed, denied in (("glibc", ["glibc"], False), ("musl", ["musl"], False),
                                      ("unknown", [], False), ("glibc", [], True), ("musl", ["glibc"], True)):
            request = {**self.packet, "recipe": guest.RECIPE, "allowedLibc": allowed}
            with (self.subTest(libc=libc, allowed=allowed),
                  patch.object(guest, "copy_verified_runtime") as copy,
                  patch.object(Path, "open", return_value=io.BytesIO(header)),
                  patch.object(Path, "chmod"),
                  patch.object(guest.sysconfig, "get_config_var", return_value="x86_64-linux-gnu"),
                  patch.object(guest, "run", side_effect=run)):
                if denied:
                    with self.assertRaisesRegex(ValueError, "VERIFY_RUNTIME_LIBC_MISMATCH"):
                        guest.prepare_runtime(request, directory, None, owner)
                else:
                    node, profile = guest.prepare_runtime(request, directory, None, owner)
                    self.assertEqual(node, directory / "node")
                    self.assertEqual(profile["libc"], libc)
                copy.assert_called_once_with("/external/node", directory / "node", "a" * 64, owner.check)


class NodeScriptTests(unittest.TestCase):
    packet = {
        "recipe": "node:script-v1", "runId": "a" * 64, "revision": "b" * 40,
        "runtime": "/external/node", "runtimeSha256": "c" * 64,
        "entry": "scripts/check.mjs", "timeoutMs": None, "sourceBytes": 1024,
        "source": {"file": "/outside/source.tar", "bytes": 1024, "sha256": "d" * 64},
        "limits": {"sourceBytes": 256 * 1024**2, "streamBytes": 1024**2, "memoryBytes": 768 * 1024**2,
                   "swapBytes": 0, "tasks": 96, "cpuQuotaPercent": 150, "tmpBytes": 64 * 1024**2,
                   "heapMiB": 192, "defaultTimeoutMs": None, "network": "isolated",
                   "workspace": "read-only", "stdin": "closed"},
    }

    def test_fixed_request_rejects_overrides_and_inconsistent_inputs(self):
        guest.validate_request(self.packet)
        for change in ({"argv": []}, {"env": {}}, {"stdin": ""}, {"dependencies": {}}, {"config": None},
                       {"timeoutMs": True}, {"sourceBytes": 2048}, {"entry": "../a.mjs"},
                       {"entry": "a.js"}, {"entry": "node_modules/a.mjs"}, {"runtimeSha256": None},
                       {"source": {**self.packet["source"], "file": "relative.tar"}}):
            with self.subTest(change=change), self.assertRaises(ValueError):
                guest.validate_request({**self.packet, **change})
        for change in ({"network": "host"}, {"tasks": 97}, {"swapBytes": False}, {"heapMiB": 512},
                       {"defaultTimeoutMs": 60_000}):
            with self.subTest(change=change), self.assertRaisesRegex(ValueError, "VERIFY_SCRIPT_LIMITS_INVALID"):
                guest.validate_request({**self.packet, "limits": {**self.packet["limits"], **change}})

    def test_unlimited_script_still_observes_owner_eof_and_stop_after_a_long_run(self):
        for control in (b"", b"stop\n"):
            with (self.subTest(control=control), patch.object(guest.time, "monotonic", return_value=10) as clock,
                  patch.object(guest.os, "read", return_value=control)):
                watch = Mock()
                watch.select.return_value = []
                owner = guest.Owner(self.packet["timeoutMs"], watch)
                self.assertIsNone(owner.deadline)
                clock.return_value += 86_400
                owner.check()
                watch.select.return_value = [(Mock(data="owner"), selectors.EVENT_READ)]
                with self.assertRaisesRegex(guest.InterruptedRun, "stopped"):
                    owner.check()
                watch.unregister.assert_called_once_with(0)

    def test_explicit_script_timeout_range_and_deadline(self):
        for value in (0, -1, 0.5, "60000", 2**53):
            with self.subTest(value=value), self.assertRaisesRegex(ValueError, "VERIFY_PACKET_INVALID"):
                guest.validate_request({**self.packet, "timeoutMs": value})
        for value in (1, 120_000, 2**53 - 1):
            guest.validate_request({**self.packet, "timeoutMs": value})
        watch = Mock()
        watch.select.return_value = []
        with patch.object(guest.time, "monotonic", return_value=10) as clock:
            owner = guest.Owner(120_000, watch)
            clock.return_value = 129.999
            owner.check()
            clock.return_value = 130
            with self.assertRaisesRegex(guest.InterruptedRun, "timeout"):
                owner.check()

    def test_requires_a_regular_staged_source_entry_and_an_offline_read_only_command(self):
        directory = Path("/private")
        owner = Mock()
        entry = ("scripts", "check.mjs")
        with (patch.object(guest, "Workspace") as constructor,
              patch.object(guest.sysconfig, "get_config_var", return_value="x86_64-linux-gnu")):
            staged = constructor.return_value
            staged.root = Mock()
            staged.source = {entry}
            for kind in (None, guest.DIR, guest.LINK):
                staged.kinds = {entry: kind}
                with self.subTest(kind=kind), self.assertRaisesRegex(ValueError, "VERIFY_SCRIPT_ENTRY_INVALID"):
                    guest.stage_script(self.packet, directory, owner, directory / "node")
            staged.kinds = {entry: guest.FILE}
            staged.source = set()
            with self.assertRaisesRegex(ValueError, "VERIFY_SCRIPT_ENTRY_INVALID"):
                guest.stage_script(self.packet, directory, owner, directory / "node")
            staged.source = {entry}
            staged.stage_archive.reset_mock()
            args = guest.stage_script(self.packet, directory, owner, directory / "node")
            staged.stage_archive.assert_called_once_with(self.packet["source"], dependencies=False)
            constructor.assert_called_with(directory / "workspace", owner.check)
            self.assertEqual(args[0], guest.BWRAP)
            for flag in ("--clearenv", "--unshare-all", "--unshare-user", "--disable-userns", "--die-with-parent"):
                self.assertIn(flag, args)
            for flag in ("--bind", "--share-net", "/bin/sh", "/external/node", "/outside/source.tar"):
                self.assertNotIn(flag, args)
            mount = args.index("/workspace")
            self.assertEqual(args[mount - 2:mount], ["--ro-bind", str(staged.root)])
            self.assertEqual(args[-5:], ["--", "/tools/node", "--max-old-space-size=192",
                                         "--", "/workspace/scripts/check.mjs"])

    def test_script_receipt_uses_the_probed_copy_and_never_collects_a_vitest_report(self):
        profile = {"runtimeSha256": self.packet["runtimeSha256"], "platform": "linux", "arch": "x64",
                   "version": "24.22.3", "modules": "137", "libc": "glibc"}
        node = Path("/private/node")
        for stopped in (False, True):
            events = []
            with (self.subTest(stopped=stopped), patch.object(guest, "read_packet", return_value=self.packet),
                  patch.object(guest, "Scope") as scope, patch.object(guest, "Owner") as owner,
                  patch.object(guest, "signal", Mock()),
                  patch.object(guest.tempfile, "TemporaryDirectory") as temp,
                  patch.object(guest, "prepare_runtime", return_value=(node, profile)) as prepare,
                  patch.object(guest, "stage_script", return_value=[guest.BWRAP]) as stage,
                  patch.object(guest, "run", return_value=("natural-exit", 3)) as run,
                  patch.object(guest, "collect_report") as collect,
                  patch.object(guest, "send", side_effect=lambda kind, _, **data: events.append((kind, data)))):
                scope.return_value.peers.return_value = set()
                owner.return_value.poll.return_value = None
                temp.return_value.__enter__.return_value = "/private"
                if stopped:
                    stage.side_effect = guest.InterruptedRun("stopped")
                self.assertEqual(guest.main(), 0, events)
                self.assertIsNone(owner.call_args.args[0])
                prepare.assert_called_once()
                self.assertEqual(stage.call_args.args[-1], node)
                collect.assert_not_called()
                kind, receipt = events[-1]
                self.assertEqual(kind, "receipt")
                self.assertTrue(receipt["treeDrained"])
                self.assertEqual(receipt["sourceSha256"], self.packet["source"]["sha256"])
                self.assertEqual({k: receipt[k] for k in guest.SCRIPT_FIELDS},
                                 {k: self.packet[k] for k in guest.SCRIPT_FIELDS})
                self.assertNotIn("summary", receipt)
                self.assertNotIn("runtime", receipt)
                self.assertNotIn("source", receipt)
                if stopped:
                    run.assert_not_called()
                    self.assertNotIn("runtimeProfile", receipt)
                    self.assertEqual(receipt["reason"], "stopped-before-start")
                    self.assertIsNone(receipt["streams"])
                    self.assertIsNone(receipt["exitCode"])
                else:
                    self.assertTrue(run.call_args.kwargs["script"])
                    self.assertEqual(run.call_args.kwargs["runtime_profile"], profile)
                    self.assertEqual(receipt["runtimeProfile"], profile)
                    self.assertEqual(receipt["exitCode"], 3)

    def test_script_batches_a_one_byte_burst_and_preserves_stream_switches(self):
        frames = []

        def record(kind, run_id, **fields):
            self.assertEqual((kind, run_id), ("chunk", self.packet["runId"]))
            frames.append((fields["seq"], fields["stream"], base64.b64decode(fields["data"], validate=True)))

        output = guest.ScriptOutput(self.packet["runId"])
        with patch.object(guest, "send", side_effect=record):
            output.append("stdout", b"!")
            self.assertEqual(frames, [(1, "stdout", b"!")])
            for _ in range(65536):
                output.append("stdout", b"x")
            self.assertEqual(frames[-1], (2, "stdout", b"x" * 65536))
            self.assertIsNone(output.deadline)
            output.append("stderr", b"a")
            output.append("stderr", b"b")
            output.append("stdout", b"c")
            output.append("stdout", b"d" * 65536)
            output.flush()
        self.assertEqual(frames[2:], [(3, "stderr", b"ab"), (4, "stdout", b"c"),
                                     (5, "stdout", b"d" * 65536)])

    def test_script_selector_flushes_sparse_data_then_stops_or_times_out_during_truncation(self):
        for reason in ("stopped", "timeout"):
            process = Mock(pid=41, returncode=-9)
            process.wait.return_value = -9
            scope = Mock()
            scope.peers.side_effect = [{41, 42}, set()]
            streams = {name: guest.ScriptStream() for name in ("stdout", "stderr")}
            frames = []
            reads = [b"!", b"a", b"b", b"cd", b"x" * 65536, b"", b""]
            pipe = iter(reads)

            def record(kind, _, **data):
                if kind == "chunk":
                    frames.append((data["seq"], base64.b64decode(data["data"], validate=True)))

            def event(fd, name):
                return selectors.SelectorKey(fd, fd, selectors.EVENT_READ, name), selectors.EVENT_READ

            def scheduled():
                yield [event(6, "stdout")]
                self.assertEqual(frames, [(1, b"!")])
                yield [event(6, "stdout")]
                self.assertAlmostEqual(owner.watch.select.call_args.args[0], 0.04)
                clock.return_value = 0.01
                yield [event(6, "stdout")]
                self.assertAlmostEqual(owner.watch.select.call_args.args[0], 0.03)
                self.assertEqual(frames, [(1, b"!")])
                clock.return_value = 0.04
                yield []  # The pending bytes' deadline wakes the selector without another read.
                self.assertEqual(frames[-1], (2, b"ab"))
                yield [event(6, "stdout")]
                scope.stop.assert_not_called()
                yield [event(6, "stdout")]
                scope.stop.assert_not_called()
                self.assertGreater(streams["stdout"].total, 65536)
                if reason == "stopped":
                    yield [event(0, "owner")]
                else:
                    clock.return_value = 0.1
                    yield []
                scope.stop.assert_called_once_with({41, 42})
                self.assertEqual(frames, [(1, b"!"), (2, b"ab"), (3, b"c")])
                yield [event(5, "exit"), event(6, "stdout"), event(7, "stderr")]

            pending = scheduled()
            with (self.subTest(reason=reason), patch.object(guest.time, "monotonic", return_value=0) as clock,
                  patch.object(guest.subprocess, "Popen", return_value=process),
                  patch.object(guest.os, "pidfd_open", return_value=5, create=True),
                  patch.object(guest.os, "close") as close, patch.object(guest, "MAX_OUTPUT", 4),
                  patch.object(guest.os, "read", side_effect=lambda fd, _: b"stop\n" if fd == 0 else next(pipe)),
                  patch.object(guest, "send", side_effect=record)):
                owner = guest.Owner(100 if reason == "timeout" else None, Mock())
                owner.watch.select.side_effect = lambda wait: next(pending) if wait else []
                result = guest.run(scope, owner, self.packet["runId"], [guest.BWRAP], streams,
                                   runtime_profile={"arch": "x64"}, script=True)
                self.assertEqual(result, (reason, -9))
                raw = b"".join(reads)
                self.assertEqual(streams["stdout"].observation(),
                                 {"eof": True, "bytes": len(raw), "sha256": hashlib.sha256(raw).hexdigest(),
                                  "retainedBytes": 4, "retainedSha256": hashlib.sha256(b"!abc").hexdigest(),
                                  "truncated": True})
                self.assertTrue(streams["stderr"].eof)
                scope.cleanup.assert_called_once_with(process)
                process.stdout.close.assert_called_once()
                process.stderr.close.assert_called_once()
                close.assert_called_once_with(5)

    def test_only_script_keeps_running_when_both_streams_exceed_one_mib(self):
        limit = 1024 ** 2
        names = ("stdout", "stderr")
        blocks = (b"a" * 65536, b"b" * 65536)
        reads = list(blocks) * 16 + [b"tail", b"tail", b"", b""]
        for script in (True, False):
            process = Mock(pid=41, returncode=0 if script else -9)
            process.wait.return_value = process.returncode
            scope = Mock()
            scope.peers.side_effect = [set()] if script else [{41, 42}, set()]
            owner = Mock(deadline=None)
            owner.poll.return_value = None
            streams = {name: guest.ScriptStream() if script else guest.Stream() for name in names}
            delivered = dict.fromkeys(names, 0)

            def event(fd, name):
                return selectors.SelectorKey(fd, fd, selectors.EVENT_READ, name), selectors.EVENT_READ

            def scheduled():
                for _ in range(16):
                    yield [event(6, "stdout"), event(7, "stderr")]
                scope.stop.assert_not_called()
                yield [event(6, "stdout"), event(7, "stderr")]
                if script:
                    scope.stop.assert_not_called()
                else:
                    scope.stop.assert_called_once_with({41, 42})
                yield [event(5, "exit"), event(6, "stdout"), event(7, "stderr")]

            def record(kind, _, **data):
                if kind == "chunk":
                    delivered[data["stream"]] += len(base64.b64decode(data["data"], validate=True))

            owner.watch.select.side_effect = scheduled()
            with (self.subTest(script=script), patch.object(guest.subprocess, "Popen", return_value=process),
                  patch.object(guest.os, "pidfd_open", return_value=5, create=True),
                  patch.object(guest.os, "close"), patch.object(guest.os, "read", side_effect=reads),
                  patch.object(guest, "send", side_effect=record)):
                result = guest.run(scope, owner, self.packet["runId"], [guest.BWRAP], streams,
                                   runtime_profile={"arch": "x64"}, script=script)
                self.assertEqual(result, ("natural-exit", 0) if script else ("output-limit", -9))
                for name, block in zip(names, blocks):
                    prefix = block * 16
                    expected = {"eof": True, "bytes": limit + 4, "sha256": hashlib.sha256(prefix + b"tail").hexdigest()}
                    if script:
                        expected.update(retainedBytes=limit, retainedSha256=hashlib.sha256(prefix).hexdigest(),
                                        truncated=True)
                    self.assertEqual(streams[name].observation(), expected)
                    self.assertEqual(delivered[name], limit if script else 0)
                scope.cleanup.assert_called_once_with(process)

    def test_script_output_is_binary_ordered_capped_and_drained_even_after_exit(self):
        process = Mock(pid=41, returncode=7)
        process.wait.return_value = 7
        scope = Mock()
        scope.peers.return_value = set()
        owner = Mock(deadline=None)
        owner.poll.return_value = None
        streams = {name: guest.ScriptStream() for name in ("stdout", "stderr")}
        events = []

        def event(fd, name):
            file = fd if name == "exit" else getattr(process, name)
            return selectors.SelectorKey(file, fd, selectors.EVENT_READ, name), selectors.EVENT_READ

        owner.watch.select.side_effect = [
            [event(6, "stdout"), event(7, "stderr")],
            [event(5, "exit"), event(6, "stdout")],
            [event(6, "stdout"), event(7, "stderr")],
        ]
        with (patch.object(guest.subprocess, "Popen", return_value=process) as spawn,
              patch.object(guest.os, "pidfd_open", return_value=5, create=True),
              patch.object(guest.os, "close"), patch.object(guest, "MAX_OUTPUT", 4),
              patch.object(guest.os, "read", side_effect=[b"\x1b[", b"\xff\x00", b"2J!", b"", b""]),
              patch.object(guest, "send", side_effect=lambda kind, _, **data: events.append((kind, data)))):
            result = guest.run(scope, owner, self.packet["runId"], [guest.BWRAP], streams,
                               runtime_profile={"arch": "x64"}, script=True)
        self.assertEqual(spawn.call_args.kwargs["stdin"], subprocess.DEVNULL)
        self.assertFalse(spawn.call_args.kwargs.get("shell"))
        self.assertEqual(result, ("natural-exit", 7))
        scope.stop.assert_not_called()
        self.assertEqual([kind for kind, _ in events],
                         ["launched", "output", "chunk", "chunk", "exited", "chunk"])
        self.assertEqual([(data["seq"], data["stream"], base64.b64decode(data["data"], validate=True))
                          for kind, data in events if kind == "chunk"],
                         [(1, "stdout", b"\x1b["), (2, "stderr", b"\xff\x00"), (3, "stdout", b"2J")])
        self.assertEqual(streams["stdout"].observation(),
                         {"eof": True, "bytes": 5, "sha256": hashlib.sha256(b"\x1b[2J!").hexdigest(),
                          "retainedBytes": 4, "retainedSha256": hashlib.sha256(b"\x1b[2J").hexdigest(),
                          "truncated": True})
        self.assertEqual(streams["stderr"].observation(),
                         {"eof": True, "bytes": 2, "sha256": hashlib.sha256(b"\xff\x00").hexdigest(),
                          "retainedBytes": 2, "retainedSha256": hashlib.sha256(b"\xff\x00").hexdigest(),
                          "truncated": False})
        self.assertTrue(streams["stderr"].eof)
        scope.cleanup.assert_called_once_with(process)


class DiagnosticTests(unittest.TestCase):
    def test_preview_strips_split_controls_and_preserves_raw_evidence(self):
        chunks = [
            b"\x1b[3", b"1mopening\x1b[0m\r\n", b"\x1b]8;;https://example.invalid\x1b",
            b"\\label\x1b]8;;\x07\n", b"x" * 8000,
            b"\n\x9b36mfinal caf\xc3", b"\xa9\x1b[0m\n", b"",
        ]
        stream = guest.Stream()
        with patch.object(guest.os, "read", side_effect=chunks):
            for _ in chunks:
                stream.read(0)
        raw = b"".join(chunks)
        self.assertEqual(stream.observation(), {
            "bytes": len(raw), "eof": True, "sha256": hashlib.sha256(raw).hexdigest(),
        })
        preview = stream.preview(include_tail=True)
        beginning, end = preview.split(guest.PREVIEW_GAP)
        self.assertTrue(beginning.startswith("opening\nlabel\n"))
        self.assertTrue(end.endswith("final café\n"))
        self.assertLessEqual(len(beginning.encode()), guest.PREVIEW)
        self.assertLessEqual(len(end.encode()), guest.PREVIEW)
        self.assertIsNone(guest.DIAGNOSTIC_CONTROL.search(preview))
        self.assertNotIn("example.invalid", preview)
        self.assertEqual(stream.preview(include_tail=False), beginning)

    def test_preview_joins_adjacent_windows_across_a_unicode_character(self):
        raw = ("x" * (guest.PREVIEW - 1) + "é café").encode()
        stream = guest.Stream()
        with patch.object(guest.os, "read", side_effect=[raw, b""]):
            stream.read(0)
            stream.read(0)
        self.assertEqual(stream.preview(include_tail=True), raw.decode())


class SummaryTests(unittest.TestCase):
    def test_incomplete_and_conflicting_reports(self):
        report = {
            "testResults": [{"name": "/workspace/example.test.mjs", "status": "passed", "message": "",
                             "assertionResults": [{"status": "pending", "title": "test", "fullName": "test"}]}],
            "numTotalTests": 1, "numPassedTests": 0, "numFailedTests": 0,
            "numPendingTests": 1, "numTodoTests": 0, "numTotalTestSuites": 1,
            "numPassedTestSuites": 1, "numFailedTestSuites": 0, "numPendingTestSuites": 0, "success": True,
        }
        result, _ = guest.normalize_report(report, "3.2.7", 0, noop)
        self.assertFalse(result["success"])
        self.assertEqual(result["counts"]["cancelled"], 1)
        self.assertEqual(result["registered"], {"files": 0, "tests": 0, "passed": 0})
        report["numPassedTests"] = 1
        with self.assertRaisesRegex(ValueError, "VERIFY_VITEST_REPORT_INVALID"):
            guest.normalize_report(report, "3.2.7", 0, noop)

    def test_truncated_report_is_distinct_from_missing(self):
        with tempfile.TemporaryDirectory(dir=os.getenv("IH_NEO_VITEST_GUEST_QA")) as directory:
            report = Path(directory) / "report.json"
            report.write_bytes(b'{"testResults":')
            self.assertEqual(guest.collect_report(report, "4.0.18", 1, noop), (None, [], "invalid"))
            report.write_bytes(b"")
            self.assertEqual(guest.collect_report(report, "4.0.18", 1, noop), (None, [], "missing"))

    def test_report_file_must_be_canonical_inside_workspace(self):
        self.assertEqual(guest.reported_file("/workspace/packages/β/test.mjs"), "packages/β/test.mjs")
        for name in ("/workspace-other/test.mjs", "/workspace/packages/./test.mjs",
                     "/workspace/packages//test.mjs", "packages/test.mjs", "/workspace/"):
            with self.subTest(name=name):
                self.assertIsNone(guest.reported_file(name))


NATIVE = all(os.getenv(name) for name in (
    "IH_NEO_VITEST_GUEST_QA", "IH_NEO_VITEST_GUEST_NODE", "IH_NEO_VITEST_GUEST_INSTALL",
))

PASS = b"""
import { test, expect } from 'vitest'
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import linked from 'guest-linked'

test('writes a fixture in the private copy', () => {
  expect(linked).toBe(7)
  expect(statSync('mode-fixture.sh').mode & 64).toBe(64)
  writeFileSync('scratch.txt', 'written in the guest')
  expect(readFileSync('scratch.txt', 'utf8')).toBe('written in the guest')
  console.log(JSON.stringify({ success: false, numPassedTests: 999 }))
})
test.skip('skipped leaf', () => {})
test.todo('todo leaf')
"""

STOP = b"""
export default {
  test: { globalSetup: './setup.mjs' }
}
"""

SETUP = b"""
import { spawn } from 'node:child_process'
export default async function () {
  const child = spawn(process.execPath, ['./child.mjs'], { stdio: ['ignore', 'pipe', 'inherit'] })
  await new Promise(resolve => child.stdout.once('data', resolve))
  process.stdout.write('child ready\\n')
  await new Promise(resolve => child.once('close', resolve))
}
"""


class GuestLauncher(unittest.TestCase):
    def invoke(self, packet, *, control=None, expected_exit=0):
        run_id = packet["runId"]
        command = [
            "/usr/bin/systemd-run", "--user", "--scope", "--quiet",
            "--unit=ih-neo-verify-" + run_id + ".scope", "--property=MemoryMax=768M",
            "--property=MemorySwapMax=0", "--property=TasksMax=96", "--property=CPUQuota=150%",
            "--", "/usr/bin/python3", "-I", "-B", "-u", str(GUEST),
        ]
        events, pending = [], bytearray()
        with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as child:
            child.stdin.write(json.dumps(packet).encode() + b"\n")
            child.stdin.flush()
            if control == "eof":
                child.stdin.close()
            try:
                with selectors.DefaultSelector() as watch:
                    watch.register(child.stdout, selectors.EVENT_READ)
                    deadline = time.monotonic() + 30
                    while watch.select(max(0, deadline - time.monotonic())):
                        data = os.read(child.stdout.fileno(), 65536)
                        if not data:
                            break
                        pending.extend(data)
                        while b"\n" in pending:
                            line, _, pending = pending.partition(b"\n")
                            event = json.loads(line)
                            self.assertEqual(event["runId"], run_id, event)
                            events.append(event)
                            if event["kind"] == control:
                                child.stdin.write(b"stop\n")
                                child.stdin.close()
                    else:
                        self.fail(f"Guest did not finish: {events!r}")
                self.assertEqual(child.wait(timeout=5), expected_exit, (events, child.stderr.read().decode()))
            finally:
                child.stdin.close()
                if child.poll() is None:
                    child.wait(timeout=10)
        self.assertFalse(pending)
        self.assertEqual(events[0]["kind"], "ready")
        return events

    def probe(self, node, digest, *, expected_exit=0):
        return self.invoke({
            "runId": hashlib.sha256(uuid.uuid4().bytes).hexdigest(),
            "recipe": guest.PROBE, "runtime": str(node), "runtimeSha256": digest,
        }, expected_exit=expected_exit)


@unittest.skipUnless(os.name == "posix" and os.getenv("IH_NEO_VITEST_GUEST_NODE"), "Linux Node required")
class NativeProbeTests(GuestLauncher):
    def test_probe_needs_no_install_or_archives_and_checks_the_runtime_digest(self):
        node = Path(os.environ["IH_NEO_VITEST_GUEST_NODE"]).resolve(strict=True)
        digest = descriptor(node)["sha256"]
        events = self.probe(node, digest)
        self.assertEqual([e["kind"] for e in events], ["ready", "receipt"])
        receipt = events[-1]
        self.assertTrue(receipt["treeDrained"])
        self.assertEqual(receipt["runtimeSha256"], digest)
        profile = receipt["runtimeProfile"]
        self.assertEqual(profile["runtimeSha256"], digest)
        self.assertEqual(profile["platform"], "linux")
        self.assertIn(profile["arch"], guest.ELF_ARCH.values())
        self.assertRegex(profile["modules"], "^[1-9][0-9]*$")
        self.assertRegex(profile["version"], r"^\d+\.\d+\.\d+")
        self.assertIn(profile["libc"], ("glibc", "musl", "unknown"))
        events = self.probe(node, "0" * 64, expected_exit=1)
        self.assertEqual([e["kind"] for e in events], ["ready", "error"])
        self.assertEqual(events[-1]["code"], "VERIFY_IMAGE_DIGEST_MISMATCH")

    def test_executable_echoing_the_arguments_is_not_node(self):
        echo = Path("/usr/bin/echo").resolve(strict=True)
        events = self.probe(echo, descriptor(echo)["sha256"], expected_exit=1)
        self.assertEqual([e["kind"] for e in events], ["ready", "error"])
        self.assertEqual(events[-1]["code"], "VERIFY_RUNTIME_PROBE_FAILED")


@unittest.skipUnless(NATIVE and os.name == "posix", "Linux runtime and prepared Vitest install required")
class NativeTests(GuestLauncher):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory(dir=os.environ["IH_NEO_VITEST_GUEST_QA"])
        cls.addClassCleanup(cls.temp.cleanup)
        cls.root = Path(cls.temp.name)
        cls.node = Path(os.environ["IH_NEO_VITEST_GUEST_NODE"]).resolve(strict=True)
        with cls.node.open("rb") as stream:
            cls.node_sha = hashlib.file_digest(stream, "sha256").hexdigest()
        install = Path(os.environ["IH_NEO_VITEST_GUEST_INSTALL"]).resolve(strict=True)
        installed = (install / "node_modules/vitest").resolve(strict=True)
        manifest = json.loads((installed / "package.json").read_text(encoding="utf-8"))
        cls.version = manifest["version"]
        cls.entry = (installed / manifest["bin"]["vitest"]).relative_to(install).as_posix()
        image = cls.root / "deps.tar"
        with tarfile.open(image, "w", format=tarfile.PAX_FORMAT) as archive:
            for directory, dirs, files in os.walk(install / "node_modules", followlinks=False):
                for name in [*dirs, *files]:
                    path = Path(directory) / name
                    relative = path.relative_to(install).as_posix()
                    if path.is_symlink():
                        archive_link(archive, relative, os.readlink(path))
                    elif path.is_file():
                        # Model a portable image. Files in a prepared store can share host inodes.
                        entry = tarfile.TarInfo(relative)
                        info = path.stat()
                        entry.size, entry.mode = info.st_size, stat.S_IMODE(info.st_mode)
                        with path.open("rb") as data:
                            archive.addfile(entry, data)
            archive_link(archive, "node_modules/guest-linked", "../packages/linked")
        cls.deps = descriptor(image)

    def execute(self, files, *, filters=(), projects=(), config=None, timeout=None, control=None,
                wrong_source_digest=False, allowed_libc=None, mismatch=False):
        run_id = hashlib.sha256(uuid.uuid4().bytes).hexdigest()
        image = self.root / (run_id + ".tar")
        with tarfile.open(image, "w", format=tarfile.PAX_FORMAT) as archive:
            archive_file(archive, "package.json", b'{"private":true,"type":"module","scripts":{"test":"vitest run"}}')
            archive_file(archive, "packages/linked/package.json", b'{"name":"guest-linked","type":"module","main":"index.js"}')
            archive_file(archive, "packages/linked/index.js", b"export default 7")
            archive_file(archive, "mode-fixture.sh", b"fixture", 0o755)
            for name, data in files.items():
                archive_file(archive, name, data)
        packet = {
            "runId": run_id, "recipe": guest.RECIPE, "revision": "0" * 40,
            "runtime": str(self.node), "runtimeSha256": self.node_sha,
            "source": descriptor(image), "dependencies": self.deps,
            "packageDir": ".", "script": "test", "entry": self.entry, "vitestVersion": self.version,
            "config": config, "projects": list(projects), "filters": list(filters), "timeoutMs": timeout,
        }
        if wrong_source_digest:
            packet["source"]["sha256"] = "0" * 64
        if allowed_libc is not None:
            packet["allowedLibc"] = allowed_libc
        events = self.invoke(packet, control=control, expected_exit=1 if wrong_source_digest or mismatch else 0)
        if mismatch:
            self.assertEqual([e["kind"] for e in events], ["ready", "error"])
            self.assertEqual(events[-1]["code"], "VERIFY_RUNTIME_LIBC_MISMATCH")
            self.assertNotIn("summary", events[-1])
            return events, events[-1]
        receipt = events[-1]
        if wrong_source_digest:
            return events, receipt
        self.assertEqual(receipt["kind"], "receipt", events)
        self.assertTrue(receipt["treeDrained"])
        self.assertEqual(receipt["sourceSha256"], packet["source"]["sha256"])
        self.assertEqual(receipt["dependencySha256"], packet["dependencies"]["sha256"])
        self.assertEqual(receipt["timeoutMs"], timeout)
        if receipt["exitCode"] is not None:
            self.assertEqual(receipt["runtimeProfile"]["runtimeSha256"], self.node_sha)
            self.assertEqual([event["runtimeProfile"] for event in events if event["kind"] == "launched"],
                             [receipt["runtimeProfile"]])
            self.assertEqual([event["exitCode"] for event in events if event["kind"] == "exited"],
                             [receipt["exitCode"]])
            for stream in receipt["streams"].values():
                self.assertTrue(stream["eof"])
                self.assertRegex(stream["sha256"], "^[0-9a-f]{64}$")
        return events, receipt

    def test_probe_matches_the_executing_test_runtime_and_libc_controls_admission(self):
        profile = self.probe(self.node, self.node_sha)[-1]["runtimeProfile"]
        # The JSON reporter captures console.log. Write directly to the worker's stdout
        # so the supervisor can compare an independent observation from the running test.
        files = {"selected.test.mjs": br"""
import { writeSync } from 'node:fs'
import { test } from 'vitest'
test('runtime', () => {
  writeSync(1, [process.platform, process.arch, process.versions.node, process.versions.modules].join('/') + '\n')
})
"""}
        allowed = [] if profile["libc"] == "unknown" else [profile["libc"]]
        _, receipt = self.execute(files, allowed_libc=allowed)
        self.assertEqual(receipt["exitCode"], 0, receipt)
        self.assertEqual(receipt["allowedLibc"], allowed)
        self.assertEqual(receipt["runtimeProfile"], profile)
        self.assertEqual(receipt["summary"]["counts"]["passed"], 1)
        actual = "/".join(profile[key] for key in ("platform", "arch", "version", "modules"))
        self.assertIn(actual, receipt["outputPreview"][0])
        if allowed:
            other = "musl" if allowed == ["glibc"] else "glibc"
            for denied in ([], [other]):
                self.execute(files, allowed_libc=denied, mismatch=True)

    def test_different_declared_source_digest_prevents_launch(self):
        events, error = self.execute({"selected.test.mjs": PASS}, wrong_source_digest=True)
        self.assertEqual([event["kind"] for event in events], ["ready", "error"])
        self.assertEqual(error["code"], "VERIFY_IMAGE_DIGEST_MISMATCH")

    def test_vitest_counts_only_executing_leaves_as_registered(self):
        files = {
            "selected.test.mjs": PASS,
            "other.test.mjs": b"throw Error('excluded by the file filter')",
            "custom.config.mjs": (
                b"""process.stdout.write('{"success":false,"numPassedTests":999}\\n');"""
                b"export default { test: { projects: [{ test: { name: 'qa' } }] } }"
            ),
        }
        _, receipt = self.execute(files, filters=["selected.test.mjs"], projects=["qa"], config="custom.config.mjs")
        self.assertEqual(receipt["exitCode"], 0, receipt)
        self.assertEqual(receipt["reportStatus"], "valid", receipt)
        self.assertIn('"numPassedTests":999', receipt["outputPreview"][0])
        self.assertEqual(receipt["summary"], {
            "success": True, "version": self.version,
            "counts": {"tests": 3, "passed": 1, "failed": 0, "skipped": 1, "todo": 1, "cancelled": 0},
            "registered": {"files": 1, "tests": 1, "passed": 1},
        })

    def test_no_matches_and_startup_config_failure(self):
        _, empty = self.execute({"selected.test.mjs": PASS}, filters=["missing.test.mjs"])
        self.assertEqual(empty["exitCode"], 0, empty)
        self.assertEqual(empty["summary"]["registered"], {"files": 0, "tests": 0, "passed": 0})
        _, broken = self.execute({"broken.config.mjs": b"export default {"}, config="broken.config.mjs")
        self.assertNotEqual(broken["exitCode"], 0, broken)
        self.assertIsNone(broken["summary"], broken)
        self.assertTrue(broken["stderrPreview"], broken)

    def test_assertion_failure(self):
        _, receipt = self.execute({
            "selected.test.mjs": b"import { test, expect } from 'vitest'; test('fails', () => expect(1).toBe(2))",
        })
        self.assertEqual(receipt["exitCode"], 1, receipt)
        self.assertEqual(receipt["reportStatus"], "valid", receipt)
        self.assertEqual(receipt["summary"]["registered"], {"files": 1, "tests": 1, "passed": 0})
        self.assertEqual(receipt["summary"]["counts"]["failed"], 1)
        self.assertIn("fails", receipt["failures"][0]["name"])
        self.assertEqual(receipt["failures"][0]["file"], "selected.test.mjs")
        self.assertNotIn("line", receipt["failures"][0])
        self.assertNotIn("column", receipt["failures"][0])

    def test_nested_failure_uses_structured_test_location(self):
        filename = "packages/feature/tests/nested.test.mjs"
        _, receipt = self.execute({
            filename: (
                b"import { test } from 'vitest'\n\n"
                b"test('nested failure', () => {\n"
                b"  throw Error('fixture note mentions helper.mjs:77:88')\n})\n"
            ),
            "location.config.mjs": b"export default { test: { includeTaskLocation: true } }",
        }, config="location.config.mjs")
        self.assertEqual(receipt["exitCode"], 1, receipt)
        self.assertEqual(receipt["reportStatus"], "valid", receipt)
        failure = receipt["failures"][0]
        self.assertEqual(failure["file"], filename, failure)
        self.assertEqual(failure["line"], 3, failure)
        # Vitest reports either the start of the test identifier or its opening parenthesis.
        self.assertIn(failure["column"], (1, 5), failure)
        self.assertIn("helper.mjs:77:88", failure["message"])

    def test_startup_failure_keeps_coloured_diagnostic_head_and_tail(self):
        _, receipt = self.execute({
            "ancestor.config.mjs": (
                br"process.stdout.write('\x1b[36mloading project\x1b[0m\n' +"
                br" 'x'.repeat(10000) + '\n\x1b[36mproject load ending\x1b[0m\n');"
                br"process.stderr.write('\x1b[31mstarting config resolution\x1b[0m\n' +"
                br" 'y'.repeat(10000) + '\n');"
                br"throw Error('\x1b[31mancestor config needs a local helper\x1b[0m');"
            ),
        }, config="ancestor.config.mjs")
        self.assertEqual(receipt["exitCode"], 1, receipt)
        self.assertEqual(receipt["reportStatus"], "missing", receipt)
        self.assertIsNone(receipt["summary"])
        self.assertEqual(receipt["failures"], [])
        stdout_head, stdout_tail = receipt["outputPreview"][0].split(guest.PREVIEW_GAP)
        stderr_head, stderr_tail = receipt["stderrPreview"].split(guest.PREVIEW_GAP)
        self.assertTrue(stdout_head.startswith("loading project\n"))
        self.assertIn("project load ending", stdout_tail)
        self.assertTrue(stderr_head.startswith("starting config resolution\n"))
        self.assertIn("ancestor config needs a local helper", stderr_tail)
        for preview in (stdout_head, stdout_tail, stderr_head, stderr_tail):
            self.assertIsNone(guest.DIAGNOSTIC_CONTROL.search(preview))
            self.assertLessEqual(len(preview.encode()), guest.PREVIEW)
        raw = b"\x1b[36mloading project\x1b[0m\n" + b"x" * 10000 + b"\n\x1b[36mproject load ending\x1b[0m\n"
        self.assertEqual(receipt["streams"]["stdout"], {
            "bytes": len(raw), "eof": True, "sha256": hashlib.sha256(raw).hexdigest(),
        })

    def test_stop_drains_vitest_and_child(self):
        events, receipt = self.execute({
            "selected.test.mjs": PASS,
            "custom.config.mjs": STOP,
            "setup.mjs": SETUP,
            "child.mjs": b"process.stdout.write('started\\n'); setInterval(() => {}, 1000)",
        }, config="custom.config.mjs", control="output")
        self.assertEqual([event["kind"] for event in events], ["ready", "launched", "output", "exited", "receipt"])
        self.assertEqual(receipt["reason"], "stopped", receipt)
        self.assertIsNone(receipt["summary"])
        self.assertTrue(receipt["outputPreview"], receipt)
        self.assertIn("child ready", receipt["outputPreview"][0])

    def test_output_budget_retains_eof_and_bounded_preview(self):
        _, receipt = self.execute({
            "selected.test.mjs": PASS,
            "custom.config.mjs": b"process.stdout.write('x'.repeat(1200000)); export default {}",
        }, config="custom.config.mjs")
        self.assertEqual(receipt["reason"], "output-limit", receipt)
        self.assertGreater(receipt["streams"]["stdout"]["bytes"], guest.MAX_OUTPUT)
        self.assertEqual(receipt["outputPreview"], [guest.PREVIEW_GAP.join(["x" * guest.PREVIEW] * 2)])
        self.assertIsNone(receipt["summary"])

    def test_owner_eof_and_timeout_during_staging(self):
        events, receipt = self.execute({}, control="eof")
        self.assertEqual([event["kind"] for event in events], ["ready", "receipt"])
        self.assertEqual(receipt["reason"], "stopped-before-start")
        self.assertIsNone(receipt["exitCode"])
        events, receipt = self.execute({}, timeout=1)
        self.assertEqual([event["kind"] for event in events], ["ready", "receipt"])
        self.assertEqual(receipt["reason"], "timeout")
        self.assertIsNone(receipt["summary"])


if __name__ == "__main__":
    unittest.main()
