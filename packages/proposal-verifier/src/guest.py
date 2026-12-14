"""Trusted supervisor. The Git tree and the Node test suite run inside bubblewrap only."""
import base64
import hashlib
import json
import os
from pathlib import Path
import resource
import selectors
import signal
import subprocess
import sys
import tempfile
import time

MAX_SOURCE = 32 * 1024 * 1024
MAX_CAPTURE = 1024 * 1024
LIMIT_SECONDS = 60
RECIPE = "node:test-v1"


def checked_scope(run_id):
    records = Path("/proc/self/cgroup").read_text().splitlines()
    value = next((line[3:] for line in records if line.startswith("0::")), "")
    group = Path("/sys/fs/cgroup") / value.lstrip("/")
    try:
        if group.name != "ih-neo-verify-" + run_id + ".scope":
            raise ValueError()
        memory = int((group / "memory.max").read_text())
        tasks = int((group / "pids.max").read_text())
        quota, period = map(int, (group / "cpu.max").read_text().split())
        if not (0 < memory <= 768*1024*1024 and 0 < tasks <= 96 and 0 < quota <= 1.5*period
                and int((group/"memory.swap.max").read_text()) == 0):
            raise ValueError()
        if set((group/"cgroup.procs").read_text().split()) != {str(os.getpid())}:
            raise ValueError()
    except (OSError, ValueError):
        raise ValueError("VERIFY_RESOURCE_SCOPE_UNAVAILABLE") from None
    return group


def drain_scope(group):
    """bubblewrap's last namespace helper can exit just after the invoking process."""
    deadline = time.monotonic() + 5
    own = os.getpid()
    while True:
        children = {int(pid) for pid in (group/"cgroup.procs").read_text().split()} - {own}
        if not children:
            return
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise RuntimeError("VERIFY_TREE_NOT_QUIESCENT")
        fds = []
        try:
            with selectors.DefaultSelector() as watch:
                for pid in children:
                    try:
                        fd = os.pidfd_open(pid)
                    except ProcessLookupError:
                        continue
                    fds.append(fd)
                    if str(pid) in (group/"cgroup.procs").read_text().split():
                        watch.register(fd, selectors.EVENT_READ)
                if watch.get_map():
                    watch.select(remaining)
        finally:
            for fd in fds:
                os.close(fd)


def send(value):
    print(json.dumps(value, separators=(",", ":")), flush=True)


def copy_runtime(source, destination, expected):
    digest = hashlib.sha256()
    with open(source, "rb") as src, destination.open("xb") as dest:
        while block := src.read(1024 * 1024):
            digest.update(block)
            dest.write(block)
    if digest.hexdigest() != expected:
        raise ValueError("VERIFY_RUNTIME_CHANGED")
    destination.chmod(0o555)


def write_tree(root, files):
    if not isinstance(files, list) or len(files) > 4096:
        raise ValueError("VERIFY_TREE_TOO_LARGE")
    total = 0
    for item in files:
        name, mode, oid = item["path"], item["mode"], item["oid"]
        parts = name.split("/")
        if (not name or any(part in ("", ".", "..") or part.lower() == ".git" for part in parts)
                or any(ord(c) < 32 or c in "\\:" for c in name) or mode not in ("100644", "100755")):
            raise ValueError("VERIFY_TREE_UNSUPPORTED")
        data = base64.b64decode(item["bytes"], validate=True)
        total += len(data)
        if total > MAX_SOURCE:
            raise ValueError("VERIFY_TREE_TOO_LARGE")
        digest = hashlib.new("sha256" if len(oid) == 64 else "sha1")
        digest.update(b"blob " + str(len(data)).encode("ascii") + b"\0" + data)
        if digest.hexdigest() != oid:
            raise ValueError("VERIFY_BLOB_MISMATCH")
        target = root.joinpath(*parts)
        target.parent.mkdir(parents=True, exist_ok=True)
        with target.open("xb") as dest:
            dest.write(data)
        target.chmod(0o555 if mode == "100755" else 0o444)


def limits():
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    resource.setrlimit(resource.RLIMIT_FSIZE, (64 * 1024 * 1024,) * 2)
    resource.setrlimit(resource.RLIMIT_NOFILE, (256, 256))
    resource.setrlimit(resource.RLIMIT_CPU, (LIMIT_SECONDS, LIMIT_SECONDS + 1))


def command(workspace, node):
    reporter = str(Path(__file__).resolve().with_name("reporter.mjs"))
    return ["/usr/bin/bwrap", "--unshare-all", "--unshare-user", "--disable-userns", "--cap-drop", "ALL",
            "--die-with-parent", "--new-session", "--clearenv", "--ro-bind", "/usr/lib", "/usr/lib",
            "--symlink", "usr/lib", "/lib", "--ro-bind", "/usr/lib64", "/usr/lib64", "--symlink", "usr/lib64", "/lib64",
            "--dev", "/dev", "--proc", "/proc", "--size", "67108864", "--tmpfs", "/tmp",
            "--dir", "/tools", "--ro-bind", str(node), "/tools/node", "--ro-bind", reporter, "/tools/reporter.mjs",
            "--ro-bind", str(workspace), "/workspace", "--remount-ro", "/", "--chdir", "/workspace",
            "--setenv", "HOME", "/tmp", "--setenv", "PATH", "/tools", "--setenv", "TZ", "UTC",
            "--", "/tools/node", "--max-old-space-size=192", "--test", "--test-concurrency=1",
            "--test-reporter=/tools/reporter.mjs"]


def stop_scope(group):
    """Signal current members of this one verified run, using kernel-bound identities."""
    own = os.getpid()
    for pid in {int(value) for value in (group/"cgroup.procs").read_text().split()} - {own}:
        try:
            fd = os.pidfd_open(pid)
        except ProcessLookupError:
            continue
        try:
            if str(pid) in (group/"cgroup.procs").read_text().split():
                signal.pidfd_send_signal(fd, signal.SIGKILL)
        except ProcessLookupError:
            pass
        finally:
            os.close(fd)


def run(workspace, node, run_id, group):
    if not hasattr(os, "pidfd_open") or not hasattr(signal, "pidfd_send_signal"):
        raise ValueError("VERIFY_PID_WATCH_UNAVAILABLE")
    started = time.monotonic()
    end = started + LIMIT_SECONDS
    reason = None
    buffers = {"stdout": bytearray(), "stderr": bytearray()}
    digests = {key: hashlib.sha256() for key in buffers}
    totals = dict.fromkeys(buffers, 0)
    with selectors.DefaultSelector() as watch:
        watch.register(0, selectors.EVENT_READ, "control")
        if watch.select(0):
            return {"reason": "stopped-before-start"}
        with subprocess.Popen(command(workspace, node), stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, env={"PATH": "/usr/bin:/bin"}, cwd="/",
                              start_new_session=True, preexec_fn=limits) as process:
            pidfd = None
            try:
                pidfd = os.pidfd_open(process.pid)
                watch.register(pidfd, selectors.EVENT_READ, "exit")
                watch.register(process.stdout, selectors.EVENT_READ, "stdout")
                watch.register(process.stderr, selectors.EVENT_READ, "stderr")
                send({"kind":"launched","runId":run_id})
                output_started = False
                remaining = {"exit", "stdout", "stderr"}
                while remaining:
                    wait = end - time.monotonic()
                    if wait <= 0:
                        if reason is not None:
                            raise RuntimeError("VERIFY_DRAIN_UNCONFIRMED")
                        reason, end = "timeout", time.monotonic() + 5
                        stop_scope(group)
                        continue
                    for key, _ in watch.select(wait):
                        kind = key.data
                        if kind == "control":
                            # An explicit stop and an owner disappearing both withdraw the run.
                            os.read(0, 4096)
                            watch.unregister(0)
                            if reason is None:
                                reason, end = "stopped", time.monotonic() + 5
                                stop_scope(group)
                        elif kind == "exit":
                            process.wait()
                            send({"kind":"exited","runId":run_id,"exitCode":process.returncode})
                            watch.unregister(key.fileobj)
                            remaining.remove(kind)
                        else:
                            block = os.read(key.fd, 65536)
                            if block:
                                if not output_started:
                                    output_started = True
                                    send({"kind":"output","runId":run_id})
                                digests[kind].update(block)
                                totals[kind] += len(block)
                                buffers[kind].extend(block[:max(0, MAX_CAPTURE - len(buffers[kind]))])
                                if totals[kind] > MAX_CAPTURE and reason is None:
                                    reason, end = "output-limit", time.monotonic() + 5
                                    stop_scope(group)
                            else:
                                watch.unregister(key.fileobj)
                                remaining.remove(kind)
                exit_code = process.wait()
            finally:
                if process.poll() is None:
                    stop_scope(group)
                    process.wait(timeout=5)
                if pidfd is not None:
                    os.close(pidfd)
    streams = {
        key: {"bytes": totals[key], "sha256": digests[key].hexdigest(), "eof": True}
        for key in buffers
    }
    summary, failures, preview, invalid = None, [], [], False
    if reason is None:
        for line in bytes(buffers["stdout"]).splitlines():
            try:
                event = json.loads(line)
                if not isinstance(event, dict) or summary is not None:
                    invalid = True
                elif event.get("kind") == "summary":
                    summary = event
                elif event.get("kind") == "failure":
                    if len(failures) < 8:
                        failures.append({
                            "name": str(event.get("name", ""))[:512],
                            "message": str(event.get("message", ""))[:1024],
                        })
                elif event.get("kind") == "output":
                    if len(preview) < 4:
                        preview.append(str(event.get("message", ""))[:512])
                else:
                    invalid = True
            except (ValueError, TypeError):
                invalid = True
    return {
        "reason": reason or "natural-exit", "exitCode": exit_code, "streams": streams,
        "summary": None if invalid else summary, "failures": failures, "outputPreview": preview,
        "stderrPreview": bytes(buffers["stderr"][:2048]).decode("utf8", "replace"),
        "elapsedMs": round((time.monotonic() - started) * 1000),
    }


def main():
    # The host sends control messages only after our ready handshake, so read-ahead is harmless.
    with os.fdopen(os.dup(0), "rb") as source:
        header = source.readline(49 * 1024 * 1024)
    if not header.endswith(b"\n"):
        raise ValueError("VERIFY_PACKET_INCOMPLETE")
    request = json.loads(header)
    if request.get("recipe") != RECIPE:
        raise ValueError("VERIFY_UNKNOWN_RECIPE")
    group = checked_scope(request["runId"])
    send({"kind": "ready", "runId": request["runId"]})
    with tempfile.TemporaryDirectory(prefix="ih-neo-verify-", dir="/tmp") as temp:
        directory = Path(temp)
        workspace = directory / "tree"
        workspace.mkdir()
        write_tree(workspace, request["files"])
        node = directory / "node"
        copy_runtime(request["runtime"], node, request["runtimeSha256"])
        result = run(workspace, node, request["runId"], group)
    drain_scope(group)
    # A receipt includes cleanup of the exported private tree.
    send({
        "kind": "receipt", "runId": request["runId"], "revision": request["revision"],
        "runtimeSha256": request["runtimeSha256"], "treeDrained": True, **result,
    })


try:
    main()
except (Exception, KeyboardInterrupt) as exc:
    detail = str(exc)
    if isinstance(exc, FileNotFoundError) and exc.filename == "/usr/bin/bwrap":
        code = "VERIFY_BUBBLEWRAP_UNAVAILABLE"
    else:
        code = detail if detail.startswith("VERIFY_") and len(detail) < 64 else "VERIFY_GUEST_FAILED"
    send({"kind": "error", "code": code})
    sys.exit(1)
