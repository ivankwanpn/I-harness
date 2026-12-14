"""Isolated unit cases only. No child process or WSL distribution is started."""

import base64
import hashlib
from importlib.util import module_from_spec, spec_from_file_location
import io
import json
import os
from pathlib import Path
import selectors
import stat
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, mock_open, patch

sys.dont_write_bytecode = True
ENTRY = Path(__file__).resolve().parents[1] / "src" / "shell-guest.py"
spec = spec_from_file_location("shell_guest", ENTRY)
shell = module_from_spec(spec)
if os.name == "posix":
    spec.loader.exec_module(shell)
else:
    with patch.dict(sys.modules, {"resource": object()}):
        spec.loader.exec_module(shell)
guest = shell.guest

RUN_ID = "a" * 64
LINUX = {"platform": "linux"}
WSL = {"platform": "wsl2", "distribution": "Ubuntu"}
LINUX_RELEASE = "6.8.0-45-generic"
WSL_RELEASE = "6.6.87.2-microsoft-standard-WSL2"
COMMAND = "  printf '%s' '明確核准'\n"
ISOLATION = {"memoryBytes": 768 * 1024**2, "swapBytes": 0, "tasks": 96, "uid": 1000,
             "cpuQuotaMicros": 150000, "cpuPeriodMicros": 100000}
LAUNCHER = {"uid": 1000, "cwd": "/workspace", "stdin": "pipe", "workspaceReadOnly": True,
            "tmpBytes": 64 * 1024**2, "networkNamespaceIsolated": True, "loopbackOnly": True,
            "capabilitiesDropped": True}


def encoded(data):
    return base64.b64encode(data).decode("ascii")


def plan(command=COMMAND, interactive=True):
    return {
        "runId": RUN_ID, "recipe": "shell:command-v1", "runtime": "/external/node", "target": LINUX.copy(),
        "runtimeSha256": "b" * 64, "revision": "c" * 40, "timeoutMs": None, "sourceBytes": 1024,
        "source": {"file": "/prepared/source.tar", "bytes": 1024, "sha256": "d" * 64},
        "commandSha256": hashlib.sha256(command.encode()).hexdigest(),
        "commandBase64": encoded(command.encode()), "policyDigest": "e" * 64, "interactive": interactive,
        "limits": {"sourceBytes": 256 * 1024**2, "streamBytes": 1024**2, "memoryBytes": 768 * 1024**2,
                   "swapBytes": 0, "tasks": 96, "cpuQuotaPercent": 150, "tmpBytes": 64 * 1024**2,
                   "defaultTimeoutMs": None, "network": "isolated", "workspace": "read-only",
                   "stdin": "pipe" if interactive else "closed", "commandBytes": 16384, "inputBytes": 4096},
    }


def frame(data=b"hello", request_id="first", eof=False, **changes):
    message = {"kind": "input", "runId": RUN_ID, "requestId": request_id,
               "data": encoded(data), "eof": eof, **changes}
    return json.dumps(message).encode() + b"\n"


class ShellTargetTests(unittest.TestCase):
    def test_only_a_selected_target_is_an_input(self):
        for target in (LINUX, WSL):
            shell.validate({**plan(), "target": target})
        incomplete = plan()
        del incomplete["target"]
        with self.assertRaisesRegex(ValueError, "VERIFY_PACKET_INVALID"):
            shell.validate(incomplete)
        for target in (None, {"platform": "wsl2"}, {**LINUX, "distribution": "Ubuntu"},
                       {"platform": "win32"}, {**WSL, "distribution": "--exec"}, {**WSL, "extra": True}):
            with self.subTest(target=target), self.assertRaisesRegex(ValueError, "VERIFY_PACKET_INVALID"):
                shell.validate({**plan(), "target": target})
        with self.assertRaisesRegex(ValueError, "VERIFY_PACKET_INVALID"):
            shell.validate({**plan(), "observedTarget": LINUX})

    def test_linux_and_wsl2_observations_are_computed_independently(self):
        for kernel, env, selected in (
            (LINUX_RELEASE, {}, LINUX), (WSL_RELEASE, {"WSL_DISTRO_NAME": "Ubuntu"}, WSL),
            (WSL_RELEASE + "+", {"WSL_DISTRO_NAME": "Debian"}, {**WSL, "distribution": "Debian"}),
        ):
            with (self.subTest(kernel=kernel, env=env), patch.object(shell.platform, "system", return_value="Linux"),
                  patch.object(shell.platform, "release", return_value=kernel),
                  patch.object(shell.os, "environ", env)):
                actual = shell.checked_target(selected)
                self.assertEqual(actual, selected)
                self.assertIsNot(actual, selected)
                other = WSL if selected == LINUX else LINUX
                with self.assertRaisesRegex(ValueError, "VERIFY_SHELL_TARGET_MISMATCH"):
                    shell.checked_target(other)

    def test_refuses_ambiguous_kernels_forged_environment_and_missing_distribution(self):
        for system, release, env, diagnostic in (
            ("Linux", WSL_RELEASE, {}, "VERIFY_SHELL_DISTRIBUTION_UNCONFIRMED"),
            ("Linux", WSL_RELEASE, {"WSL_DISTRO_NAME": ""}, "VERIFY_SHELL_DISTRIBUTION_UNCONFIRMED"),
            ("Linux", WSL_RELEASE, {"WSL_DISTRO_NAME": "Ubuntu\n"}, "VERIFY_SHELL_DISTRIBUTION_UNCONFIRMED"),
            ("Linux", WSL_RELEASE, {"WSL_DISTRO_NAME": "ubuntu"}, "VERIFY_SHELL_TARGET_MISMATCH"),
            ("Linux", LINUX_RELEASE, {"WSL_DISTRO_NAME": "Ubuntu"}, "VERIFY_SHELL_TARGET_UNCONFIRMED"),
            ("Linux", LINUX_RELEASE, {"WSL_INTEROP": "/run/WSL/1"}, "VERIFY_SHELL_TARGET_UNCONFIRMED"),
            ("Linux", "4.4.0-19041-Microsoft", {"WSL_DISTRO_NAME": "Ubuntu"}, "VERIFY_SHELL_TARGET_UNCONFIRMED"),
            ("Linux", "6.6-microsoft-standard-WSL20", {}, "VERIFY_SHELL_TARGET_UNCONFIRMED"),
            ("Linux", "", {}, "VERIFY_SHELL_TARGET_UNCONFIRMED"),
            ("Darwin", WSL_RELEASE, {"WSL_DISTRO_NAME": "Ubuntu"}, "VERIFY_SHELL_TARGET_UNCONFIRMED"),
        ):
            with (self.subTest(system=system, release=release, env=env),
                  patch.object(shell.platform, "system", return_value=system),
                  patch.object(shell.platform, "release", return_value=release),
                  patch.object(shell.os, "environ", env),
                  self.assertRaisesRegex(ValueError, diagnostic)):
                shell.checked_target(WSL)

    def test_unidentified_distribution_is_rejected_before_any_runtime_or_command(self):
        with (patch.object(os, "getuid", return_value=1000, create=True),
              patch.object(os, "geteuid", return_value=1000, create=True),
              patch.object(shell.platform, "system", return_value="Linux"),
              patch.object(shell.platform, "release", return_value=WSL_RELEASE),
              patch.object(shell.os, "environ", {}),
              patch.object(guest, "read_packet", return_value={**plan(), "target": WSL}),
              patch.object(guest, "prepare_runtime") as prepare, patch.object(guest, "send") as send):
            self.assertEqual(guest.main(shell=shell.Shell()), 1)
        prepare.assert_not_called()
        send.assert_called_once_with("error", RUN_ID, code="VERIFY_SHELL_DISTRIBUTION_UNCONFIRMED")


class ShellTests(unittest.TestCase):
    def test_exact_text_and_independent_policy_validation(self):
        for text in (COMMAND, " ", "😀" * 4096):
            self.assertEqual(shell.validate(plan(text)), text)
        for text in ("", "a\0b", "😀" * 4097):
            with self.assertRaises(ValueError):
                shell.validate(plan(text))
        for change in ({"commandSha256": "0" * 64}, {"policyDigest": "bad"}, {"interactive": 1},
                       {"commandBase64": encoded(b"\xff")}, {"argv": []}, {"entry": "test.mjs"},
                       {"env": {}}, {"cwd": "/"}, {"sourceBytes": 4096}, {"timeoutMs": 0}):
            with self.subTest(key=next(iter(change))), self.assertRaises(ValueError):
                shell.validate({**plan(), **change})
        for change in ({"network": "host"}, {"stdin": "closed"}, {"inputBytes": 4097}, {"swapBytes": False}):
            with self.subTest(change=change), self.assertRaisesRegex(ValueError, "VERIFY_SHELL_LIMITS_INVALID"):
                shell.validate({**plan(), "limits": {**plan()["limits"], **change}})

    def test_offline_read_only_bindings_and_single_literal_command_argument(self):
        packet = plan()
        directory = Path("/private")
        node = directory / "node"
        binary = {"sha256": "f" * 64, "bytes": 2048}
        with (patch.object(guest, "Workspace") as workspace,
              patch.object(Path, "mkdir"), patch.object(Path, "write_text") as write,
              patch.object(os, "mkfifo", create=True), patch.object(os, "readlink", return_value="net:[1]"),
              patch.object(guest.sysconfig, "get_config_var", return_value="x86_64-linux-gnu"),
              patch.object(shell, "observed_limits", return_value=ISOLATION),
              patch.object(shell, "stage_tool", return_value=binary) as stage):
            workspace.return_value.root = directory / "workspace"
            args, evidence = shell.stage(packet, shell.validate(packet), directory, node, Mock(), Mock())
        workspace.return_value.stage_archive.assert_called_once_with(packet["source"], dependencies=False)
        self.assertEqual(args[0], guest.BWRAP)
        self.assertEqual(args.count(COMMAND), 1)
        self.assertEqual(args[-6:], ["/bin/sh", "-c", shell.BOOTSTRAP, "sh", COMMAND, "net:[1]"])
        self.assertNotIn(COMMAND, shell.BOOTSTRAP)
        self.assertNotIn(COMMAND, write.call_args.args[0])
        self.assertEqual([call.args[1].name for call in stage.call_args_list], ["sh", *shell.TOOLS])
        self.assertEqual(evidence["interpreter"], {"name": "sh", "path": "/bin/sh", **binary})
        self.assertEqual(evidence["isolation"], ISOLATION)
        for flag in ("--unshare-all", "--disable-userns", "--clearenv", "--cap-drop", "--new-session"):
            self.assertIn(flag, args)
        for forbidden in ("/usr/bin", "--bind", "--share-net", "/external/node", "/prepared/source.tar"):
            self.assertNotIn(forbidden, args)
        for target, source in (("/workspace", directory / "workspace"), ("/tools/node", node),
                               ("/bin", directory / "bin")):
            end = args.index(target)
            self.assertEqual(args[end - 2:end], ["--ro-bind", str(source)])

    def test_interpreter_evidence_hashes_the_exact_copy_and_rejects_privileged_files(self):
        data = b"\x7fELFfixture"
        info = SimpleNamespace(st_uid=0, st_mode=stat.S_IFREG | 0o755, st_size=len(data),
                               st_dev=1, st_ino=2, st_mtime_ns=3, st_ctime_ns=4)
        source, target = Mock(), Mock()
        source.resolve.return_value = Path("/usr/bin/dash")
        target.name = "sh"
        target.open = mock_open()

        def opened(_path):
            reader = io.BytesIO(data)
            reader.fileno = lambda: 40
            return reader

        with patch.object(guest, "open_regular", side_effect=opened), patch.object(os, "fstat", return_value=info):
            result = shell.stage_tool(source, target, Mock())
            self.assertEqual(result, {"sha256": hashlib.sha256(data).hexdigest(), "bytes": len(data)})
            target.open().write.assert_called_once_with(data)
            target.chmod.assert_called_once_with(0o500)
            for mode in (0o4755, 0o2755, 0o777):
                info.st_mode = stat.S_IFREG | mode
                with self.assertRaisesRegex(ValueError, "VERIFY_SHELL_UNAVAILABLE"):
                    shell.stage_tool(source, target, Mock())

    def test_observed_limits_fail_closed_on_root_or_excess_capacity(self):
        records = {"cpu.max": "150000 100000", "memory.max": str(768 * 1024**2),
                   "memory.swap.max": "0", "pids.max": "96"}
        scope = Mock()
        scope.read.side_effect = records.__getitem__
        with (patch.object(os, "getuid", create=True, return_value=1000) as uid,
              patch.object(os, "geteuid", create=True, return_value=1000) as euid):
            self.assertEqual(shell.observed_limits(scope), ISOLATION)
            with patch.dict(records, {"cpu.max": "150001 100000"}), self.assertRaises(ValueError):
                shell.observed_limits(scope)
            uid.return_value = euid.return_value = 0
            with self.assertRaises(ValueError):
                shell.observed_limits(scope)

    def test_launcher_must_report_the_same_private_execution_environment(self):
        self.assertIs(shell.checked_launcher(LAUNCHER, ISOLATION, True), LAUNCHER)
        shell.checked_launcher({**LAUNCHER, "stdin": "closed"}, ISOLATION, False)
        for change in ({"uid": 0}, {"uid": 1001}, {"cwd": "/"}, {"stdin": "closed"}, {"tmpBytes": 0},
                       {"workspaceReadOnly": False}, {"networkNamespaceIsolated": False},
                       {"loopbackOnly": False}, {"capabilitiesDropped": 1}):
            with self.subTest(change=change), self.assertRaisesRegex(ValueError, "VERIFY_SHELL_ISOLATION"):
                shell.checked_launcher({**LAUNCHER, **change}, ISOLATION, True)

    def test_missing_or_false_observation_never_releases_the_approval_gate(self):
        for facts, observed in ((LAUNCHER, WSL), ({**LAUNCHER, "uid": 0}, WSL),
                                ({**LAUNCHER, "tmpBytes": 0}, WSL), (LAUNCHER, LINUX),
                                (LAUNCHER, {**WSL, "distribution": "Debian"})):
            session = shell.Shell()
            session.interactive = True
            session.target = WSL
            session.evidence = {"isolation": ISOLATION}
            session.gate = Mock()
            session.run_id = RUN_ID
            owner = Mock(deadline=None)
            owner.watch.get_map.return_value = {}
            owner.watch.select.return_value = [(selectors.SelectorKey(4, 4, selectors.EVENT_READ, "launcher"), 1)]
            process = Mock()
            packet = json.dumps(facts).encode() + b"\n"
            with (self.subTest(facts=facts, observed=observed),
                  patch.object(shell, "observed_target", return_value=observed.copy()),
                  patch.object(os, "pipe2", create=True, return_value=(5, 6)),
                  patch.object(os, "O_CLOEXEC", create=True, new=0), patch.object(os, "O_NONBLOCK", create=True, new=0),
                  patch.object(os, "O_NOFOLLOW", create=True, new=0),
                  patch.object(shell.signal, "set_wakeup_fd", return_value=-1),
                  patch.object(os, "open", return_value=7), patch.object(os, "set_blocking"),
                  patch.object(os, "close"), patch.object(os, "write", return_value=1) as release,
                  patch.object(os, "read", side_effect=[packet[:10], packet[10:]])):
                try:
                    if facts == LAUNCHER and observed == WSL:
                        session.attach(process, owner)
                        release.assert_called_once_with(7, b"\1")
                        self.assertEqual(session.evidence["launcher"], LAUNCHER)
                        self.assertEqual(session.evidence["observedTarget"], WSL)
                        self.assertIsNot(session.evidence["observedTarget"], session.target)
                    else:
                        with self.assertRaises(ValueError):
                            session.attach(process, owner)
                        release.assert_not_called()
                finally:
                    session.release()


class InputPipeTests(unittest.TestCase):
    def setUp(self):
        self.process = Mock()
        self.process.poll.return_value = None
        self.process.stdin.fileno.return_value = 42
        self.watch = Mock()
        with patch.object(os, "set_blocking") as nonblocking:
            self.port = shell.InputPipe(RUN_ID, self.process, self.watch)
            nonblocking.assert_called_once_with(42, False)
        self.addCleanup(self.port.close)
        sender = patch.object(guest, "send")
        self.send = sender.start()
        self.addCleanup(sender.stop)

    def test_fragmented_frame_and_short_writes_are_not_delivery(self):
        payload = "資料\n".encode()
        packet = frame(payload, eof=True)
        self.assertTrue(self.port.receive(packet[:-1]))
        self.watch.register.assert_not_called()
        self.assertTrue(self.port.receive(packet[-1:]))
        self.watch.register.assert_called_once_with(self.process.stdin, selectors.EVENT_WRITE, "input")
        with patch.object(os, "write", side_effect=[BlockingIOError(), 3, 4]) as write:
            self.port.write_ready()
            self.port.write_ready()
            self.send.assert_not_called()
            self.process.stdin.close.assert_not_called()
            self.port.write_ready()
            self.assertEqual([bytes(c.args[1]) for c in write.call_args_list], [payload, payload, payload[3:]])
        self.process.stdin.close.assert_called_once()
        self.watch.unregister.assert_called_once_with(self.process.stdin)
        self.send.assert_called_once_with("inputAck", RUN_ID, requestId="first", bytes=len(payload), eof=True,
                                         sha256=hashlib.sha256(payload).hexdigest())

    def test_eof_only_does_not_wait_for_a_full_pipe_to_become_writable(self):
        with patch.object(os, "write") as write:
            self.port.receive(frame(b"", eof=True))
            write.assert_not_called()
        self.watch.register.assert_not_called()
        self.process.stdin.close.assert_called_once()
        self.send.assert_called_once_with("inputAck", RUN_ID, requestId="first", bytes=0, eof=True,
                                         sha256=hashlib.sha256(b"").hexdigest())

    def test_cancel_removes_blocked_writer_and_does_not_deliver_an_unapproved_eof(self):
        self.port.receive(frame(b"x" * 4096))
        cancel = {"kind": "cancelInput", "runId": RUN_ID, "requestId": "first"}
        with patch.object(os, "write", return_value=2) as write:
            self.port.write_ready()
            self.assertTrue(self.port.receive(json.dumps(cancel).encode() + b"\n"))
            self.port.write_ready()
            write.assert_called_once()
        self.send.assert_called_once_with("inputRejected", RUN_ID, requestId="first", closed=False)
        self.watch.unregister.assert_called_once_with(self.process.stdin)
        self.process.stdin.close.assert_not_called()
        with self.assertRaises(ValueError):
            self.port.receive(frame())
        self.assertFalse(self.port.receive(b"stop\n"))

    def test_rejects_duplicate_bad_utf8_bad_ids_and_cross_run_input(self):
        for data in (frame(runId="f" * 64), frame(b""), frame(b"\xff"), frame(b"a" * 4097),
                     frame(request_id=""), frame(eof=1), frame(kind="ready")):
            with self.assertRaises(ValueError):
                self.port.receive(data)
        self.port.receive(frame())
        with self.assertRaises(ValueError):
            self.port.receive(frame(request_id="other"))
        self.send.assert_not_called()

    def test_no_positive_ack_when_the_reader_or_process_is_gone(self):
        self.port.receive(frame())
        with patch.object(os, "write", side_effect=BrokenPipeError()):
            self.port.write_ready()
        self.send.assert_called_once_with("inputRejected", RUN_ID, requestId="first", closed=True)
        self.assertTrue(self.port.closed)
        self.process.stdin.close.assert_not_called()

    def test_process_exit_wins_over_pending_writable_event(self):
        self.port.receive(frame())
        self.process.poll.return_value = 0
        with patch.object(os, "write") as write:
            self.port.write_ready()
            write.assert_not_called()
        self.send.assert_called_once_with("inputRejected", RUN_ID, requestId="first", closed=True)
        self.process.stdin.close.assert_not_called()

    def test_revocation_discards_partial_input_and_eof_without_closing_the_writer(self):
        self.port.receive(frame(b"data", eof=True) + b"partial")
        with patch.object(os, "write", return_value=1) as write:
            self.port.write_ready()
            self.assertEqual(self.port.offset, 1)
            self.port.revoke()
            self.port.write_ready()
            self.port.receive(frame(b"", eof=True))
            write.assert_called_once()
        self.assertTrue(self.port.closed)
        self.assertFalse(self.port.watching)
        self.assertIsNone(self.port.active)
        self.assertEqual(self.port.data, b"")
        self.assertFalse(self.port.eof)
        self.assertEqual(self.port.offset, 0)
        self.assertFalse(self.port.partial)
        self.assertFalse(self.port.seen)
        self.watch.unregister.assert_called_once_with(self.process.stdin)
        self.process.stdin.close.assert_not_called()
        self.send.assert_not_called()

    def test_stop_in_the_same_control_read_preempts_eof(self):
        self.assertFalse(self.port.receive(frame(b"", eof=True) + b"stop\n"))
        self.assertTrue(self.port.closed)
        self.process.stdin.close.assert_not_called()
        self.send.assert_not_called()

    def test_owner_signal_or_expired_deadline_preempts_a_ready_eof(self):
        for reason in ("stopped", "timeout"):
            with self.subTest(reason=reason), patch.object(os, "set_blocking"), \
                    patch.object(os, "read", return_value=frame(b"", eof=True)):
                owner = guest.Owner(None, self.watch)
                owner.channel = shell.InputPipe(RUN_ID, self.process, self.watch)
                if reason == "timeout":
                    owner.deadline = 0
                else:
                    owner.on_signal(None, None)
                self.assertEqual(owner.poll(readable=True), reason)
                self.assertTrue(owner.channel.closed)
                self.process.stdin.close.assert_not_called()
                self.send.assert_not_called()


class ShellLoopTests(unittest.TestCase):
    def test_closed_shell_main_binds_launch_evidence_and_the_one_selected_command(self):
        request = plan(interactive=False)
        evidence = {"interpreter": {"name": "sh", "path": "/bin/sh", "sha256": "4" * 64, "bytes": 120000},
                    "observedTarget": LINUX.copy(),
                    "isolation": ISOLATION, "launcher": {**LAUNCHER, "stdin": "closed"}}
        profile = {"platform": "linux", "arch": "x64", "version": "24.22.3", "modules": "137",
                   "libc": "glibc", "runtimeSha256": request["runtimeSha256"]}
        process = Mock(pid=41, returncode=7, stdin=None)
        process.wait.return_value = 7
        session = shell.Shell()
        events = []
        node = Path("/private/node")
        args = [guest.BWRAP, "--", "/bin/sh", "-c", shell.BOOTSTRAP, "sh", COMMAND, "net:[1]"]

        def event(fd, name):
            return selectors.SelectorKey(fd, fd, selectors.EVENT_READ, name), selectors.EVENT_READ

        with (patch.object(os, "getuid", return_value=1000, create=True),
              patch.object(os, "geteuid", return_value=1000, create=True),
              patch.object(guest, "read_packet", return_value=request),
              patch.object(shell, "observed_target", return_value=LINUX.copy()),
              patch.object(guest, "Scope") as scope, patch.object(guest, "Owner") as owner,
              patch.object(guest, "signal", Mock()), patch.object(guest.tempfile, "TemporaryDirectory") as temp,
              patch.object(guest, "prepare_runtime", return_value=(node, profile)) as prepare,
              patch.object(shell, "stage", return_value=(args, evidence)) as stage,
              patch.object(session, "attach"), patch.object(guest.subprocess, "Popen", return_value=process) as spawn,
              patch.object(os, "pidfd_open", return_value=5, create=True), patch.object(os, "close"),
              patch.object(os, "read", side_effect=[b"result", b"", b""]),
              patch.object(guest, "send", side_effect=lambda kind, key, **fields: events.append((kind, key, fields)))):
            scope.return_value.peers.return_value = set()
            temp.return_value.__enter__.return_value = "/private"
            owner.return_value.poll.return_value = None
            owner.return_value.deadline = None
            owner.return_value.watch.select.side_effect = [
                [event(6, "stdout")], [event(5, "exit"), event(6, "stdout"), event(8, "stderr")],
            ]
            self.assertEqual(guest.main(shell=session), 0, events)
            prepare.assert_called_once()
            stage.assert_called_once_with(request, COMMAND, Path("/private"), node, scope.return_value,
                                          owner.return_value)
            spawn.assert_called_once()
            self.assertEqual(spawn.call_args.args[0], args)
            self.assertIs(spawn.call_args.kwargs["stdin"], guest.subprocess.DEVNULL)
            self.assertFalse(spawn.call_args.kwargs.get("shell"))
            scope.return_value.cleanup.assert_called_once_with(process)
        self.assertEqual([kind for kind, _, _ in events],
                         ["ready", "launched", "output", "chunk", "exited", "receipt"])
        self.assertEqual(base64.b64decode(events[3][2]["data"], validate=True), b"result")
        self.assertTrue(all(key == RUN_ID for _, key, _ in events))
        receipt = events[-1][2]
        self.assertEqual(receipt["exitCode"], 7)
        self.assertTrue(receipt["treeDrained"])
        self.assertEqual(receipt["streams"]["stdout"]["retainedSha256"], hashlib.sha256(b"result").hexdigest())
        self.assertEqual({k: receipt[k] for k in shell.FIELDS}, {k: request[k] for k in shell.FIELDS})
        for record in (events[1][2], receipt):
            self.assertEqual(record["runtimeProfile"], profile)
            self.assertEqual({k: record[k] for k in evidence}, evidence)
            for key in ("command", "commandBase64", "runtime", "source", "target"):
                self.assertNotIn(key, record)

    def test_stop_preempts_a_blocked_writer_and_reaps_the_scope_without_polling(self):
        scope = Mock()
        scope.peers.side_effect = [{41, 42}, set()]
        process = Mock(pid=41, returncode=-9)
        process.wait.return_value = -9
        process.poll.return_value = None
        process.stdin.fileno.return_value = 7
        session = shell.Shell()
        session.interactive = True
        session.evidence = {"isolation": ISOLATION, "launcher": LAUNCHER}
        watch = Mock()
        owner = guest.Owner(None, watch)
        streams = {k: guest.ScriptStream() for k in ("stdout", "stderr")}
        sent = []

        def attach(child, control):
            session.port = shell.InputPipe(RUN_ID, child, watch)
            control.channel = session.port

        def event(fd, name):
            return selectors.SelectorKey(fd, fd, selectors.EVENT_READ, name), selectors.EVENT_READ

        def schedule():
            self.assertIsNone(watch.select.call_args.args[0])
            yield [event(0, "owner")]
            self.assertTrue(session.port.watching)
            self.assertIsNone(watch.select.call_args.args[0])
            yield [event(7, "input")]
            self.assertIsNone(watch.select.call_args.args[0])
            yield [event(7, "input"), event(0, "owner")]
            scope.stop.assert_called_once_with({41, 42})
            yield [event(5, "exit"), event(6, "stdout"), event(8, "stderr")]

        events = schedule()
        watch.select.side_effect = lambda wait: [] if wait == 0 else next(events)
        with (patch.object(guest.subprocess, "Popen", return_value=process) as spawn,
              patch.object(session, "attach", side_effect=attach),
              patch.object(os, "pidfd_open", return_value=5, create=True),
              patch.object(os, "close"), patch.object(os, "set_blocking"),
              patch.object(os, "write", side_effect=BlockingIOError) as write,
              patch.object(os, "read", side_effect=[frame(), b"stop\n", b"", b""]),
              patch.object(guest, "send", side_effect=lambda kind, _, **data: sent.append(kind))):
            result = guest.run(scope, owner, RUN_ID, [guest.BWRAP], streams, runtime_profile={"arch": "x64"},
                               script=True, shell=session)
        self.assertEqual(spawn.call_args.kwargs["stdin"], guest.subprocess.PIPE)
        self.assertEqual(sent, ["launched", "exited"])
        self.assertEqual(result, ("stopped", -9))
        write.assert_called_once()
        self.assertTrue(all(item.eof for item in streams.values()))
        process.stdin.close.assert_called_once()
        scope.cleanup.assert_called_once_with(process)

    def test_root_is_refused_before_preparing_any_binary(self):
        with (patch.object(os, "getuid", return_value=0, create=True),
              patch.object(os, "geteuid", return_value=0, create=True),
              patch.object(guest, "read_packet", return_value=plan()), patch.object(guest, "send") as send,
              patch.object(guest, "prepare_runtime") as prepare):
            self.assertEqual(guest.main(shell=shell.Shell()), 1)
        prepare.assert_not_called()
        send.assert_called_once_with("error", RUN_ID, code="VERIFY_RESOURCE_SCOPE_UNAVAILABLE")


class ShellShutdownTests(unittest.TestCase):
    """Model a script that runs its normal tail as soon as the last writer closes."""

    def exercise(self, cause):
        watch = Mock()
        scope = Mock()
        process = Mock(pid=41, returncode=-9)
        process.wait.return_value = -9
        process.stdin.fileno.return_value = 7
        process.stdin.closed = False
        session = shell.Shell()
        session.interactive = True
        session.evidence = {}
        streams = {k: guest.ScriptStream() for k in ("stdout", "stderr")}
        peers = {41, 42}
        trace = []
        stdout = [b"ready 2\n"]

        def close():
            trace.append("stdin")
            process.stdin.closed = True
            if peers:
                stdout.append(b"eof 2\n")

        def stop(members):
            if members:
                trace.append("stop")
                self.assertEqual(members, peers)
                self.assertTrue(session.port.closed)

        def cleanup(child):
            self.assertIs(child, process)
            trace.append("cleanup")
            peers.clear()

        def attach(child, control):
            if cause == "rollback":
                raise OSError("attach failed")
            session.port = shell.InputPipe(RUN_ID, child, watch)
            control.channel = session.port
            if cause == "attached-error":
                raise OSError("registration failed")

        def read(fd, _):
            if fd == 0:
                return b"" if cause == "owner-eof" else b"stop\n"
            if fd == 6 and stdout:
                return stdout.pop(0)
            return b""

        def event(fd, name):
            return selectors.SelectorKey(fd, fd, selectors.EVENT_READ, name), selectors.EVENT_READ

        def schedule():
            yield [event(6, "stdout")]
            if cause == "timeout":
                clock.return_value = 1
                yield []
            elif cause == "signal":
                owner.on_signal(None, None)
                yield [event(9, "signal")]
            elif cause == "error":
                raise OSError("selector failed")
            elif cause == "parent-exit":
                peers.remove(41)
                yield [event(5, "exit"), event(0, "owner")]
            else:
                yield [event(0, "owner")]
            # Sending a signal does not prove that the descendant has exited.
            scope.stop.assert_called_once()
            peers.clear()
            exited = [] if cause == "parent-exit" else [event(5, "exit")]
            yield [*exited, event(6, "stdout"), event(8, "stderr")]
            if not streams["stdout"].eof:
                yield [event(6, "stdout")]

        process.stdin.close.side_effect = close
        scope.peers.side_effect = lambda: peers.copy()
        scope.stop.side_effect = stop
        scope.cleanup.side_effect = cleanup
        events = schedule()
        watch.select.side_effect = lambda wait: [] if wait == 0 else next(events)
        with (patch.object(guest.subprocess, "Popen", return_value=process),
              patch.object(session, "attach", side_effect=attach),
              patch.object(os, "pidfd_open", return_value=5, create=True),
              patch.object(os, "close"), patch.object(os, "set_blocking"),
              patch.object(guest.time, "monotonic", return_value=0) as clock,
              patch.object(os, "read", side_effect=read), patch.object(guest, "send")):
            owner = guest.Owner(1000 if cause == "timeout" else None, watch)

            def run():
                return guest.run(scope, owner, RUN_ID, [guest.BWRAP], streams,
                                 runtime_profile={"arch": "x64"}, script=True, shell=session)

            if cause in ("error", "rollback", "attached-error"):
                with self.assertRaises(OSError):
                    run()
                self.assertEqual(trace, ["cleanup", "stdin"])
            else:
                self.assertEqual(run(), ("timeout" if cause == "timeout" else "stopped", -9))
                facts = streams["stdout"].observation()
                self.assertEqual(facts["bytes"], 8, facts)
                self.assertEqual(facts["sha256"], "3b6f84fac6f8cab1d1155b73ed29f844788856cac81e1eabc6368af887496dc3")
                self.assertEqual(facts["retainedBytes"], 8)
                self.assertEqual(facts["retainedSha256"], facts["sha256"])
                self.assertTrue(facts["eof"])
                self.assertEqual(trace, ["stop", "cleanup", "stdin"])
        process.stdin.close.assert_called_once()
        process.stdout.close.assert_called_once()
        process.stderr.close.assert_called_once()

    def test_cancellation_does_not_run_the_eof_tail(self):
        for cause in ("stop", "owner-eof", "timeout", "signal", "parent-exit"):
            with self.subTest(cause=cause):
                self.exercise(cause)

    def test_errors_and_attachment_rollback_reap_before_closing_stdin(self):
        for cause in ("error", "rollback", "attached-error"):
            with self.subTest(cause=cause):
                self.exercise(cause)

    def test_failed_scope_check_does_not_turn_into_implicit_eof_or_success(self):
        for recovered in (True, False):
            with self.subTest(recovered=recovered), patch.object(os, "set_blocking"):
                session = shell.Shell()
                process = Mock()
                process.poll.return_value = None
                session.port = shell.InputPipe(RUN_ID, process, Mock())
                trace = []
                process.kill.side_effect = lambda: trace.append("kill")
                process.wait.side_effect = lambda timeout: trace.append("wait")
                process.stdin.close.side_effect = lambda: trace.append("stdin")

                def cleanup(child):
                    self.assertTrue(session.port.closed)
                    trace.append("cleanup")
                    if not recovered or trace.count("cleanup") == 1:
                        raise RuntimeError("VERIFY_DRAIN_UNCONFIRMED")

                scope = Mock()
                scope.cleanup.side_effect = cleanup
                with self.assertRaisesRegex(RuntimeError, "VERIFY_DRAIN_UNCONFIRMED"):
                    session.shutdown(scope, process)
                self.assertEqual(trace, ["cleanup", "kill", "wait", "cleanup"] + (["stdin"] if recovered else []))


if __name__ == "__main__":
    unittest.main()
