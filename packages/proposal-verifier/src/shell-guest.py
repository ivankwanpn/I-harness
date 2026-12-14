"""Linux-only shell recipe. Load the supervisor shipped next to this isolated entry point."""

import base64
import hashlib
from importlib.util import module_from_spec, spec_from_file_location
import os
from pathlib import Path
import platform
import re
import selectors
import signal
import stat
import sys
import time

sys.dont_write_bytecode = True
spec = spec_from_file_location("verifier_guest", Path(__file__).resolve().with_name("vitest-guest.py"))
guest = module_from_spec(spec)
spec.loader.exec_module(guest)
require = guest.require

RECIPE = "shell:command-v1"
FIELDS = ("recipe", "revision", "runtimeSha256", "sourceBytes", "limits", "timeoutMs",
          "commandSha256", "policyDigest", "interactive")
TOOLS = ("cat", "ls", "wc", "grep", "sed", "head", "tail", "sort", "cut", "tr", "find", "diff")
COMMAND_BYTES = 16384
INPUT_BYTES = 4096
CONTROL_LIMIT = 16 * 1024
DISTRIBUTION = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}")
WSL2_KERNEL = re.compile(r"(?:^|-)microsoft-standard-wsl2(?:$|[-+.])", re.ASCII | re.IGNORECASE)

# The first sh executes only this fixed bootstrap. The pinned Node child inherits the
# exact cwd, namespaces and fd 0 of the shell which will exec the approved command.
# No user text is interpolated. The supervisor reads one record before releasing it.
BOOTSTRAP = '/tools/node --no-warnings /bin/.observe.cjs "$2" && exec /bin/sh -c -- "$1"'
OBSERVER = r"""
const fs = require('node:fs')
const text = path => fs.readFileSync(path, 'utf8')
const mounts = text('/proc/self/mountinfo').trim().split('\n').map(line => line.split(' '))
const workspace = mounts.find(fields => fields[4] === '/workspace')
const tmp = fs.statfsSync('/tmp')
const input = fs.fstatSync(0)
const closed = input.isCharacterDevice() && input.rdev === fs.statSync('/dev/null').rdev
const links = text('/proc/net/dev').trim().split('\n').slice(2).map(line => line.split(':')[0].trim())
const uid = process.getuid()
const facts = {
  uid: uid === process.geteuid() ? uid : -1,
  cwd: process.cwd(),
  stdin: input.isFIFO() ? 'pipe' : closed ? 'closed' : 'other',
  workspaceReadOnly: !!workspace && workspace[5].split(',').includes('ro'),
  tmpBytes: tmp.type === 0x01021994 ? tmp.blocks * tmp.bsize : 0,
  networkNamespaceIsolated: fs.readlinkSync('/proc/self/ns/net') !== process.argv[2],
  loopbackOnly: links.length === 1 && links[0] === 'lo',
  capabilitiesDropped: /^CapEff:\s+0+$/m.test(text('/proc/self/status')),
}
const gate = fs.openSync('/bin/.release', 'r')
fs.writeSync(1, JSON.stringify(facts) + '\n')
const token = Buffer.alloc(1)
if (fs.readSync(gate, token, 0, 1) !== 1 || token[0] !== 1) process.exit(125)
fs.closeSync(gate)
"""


def decode_text(encoded, limit, code):
    require(isinstance(encoded, str) and len(encoded) <= 4 * ((limit + 2) // 3), code)
    try:
        data = base64.b64decode(encoded, validate=True)
        require(len(data) <= limit and base64.b64encode(data).decode("ascii") == encoded, code)
        return data.decode("utf-8")
    except ValueError:
        raise ValueError(code) from None


def valid_target(target):
    if not isinstance(target, dict):
        return False
    if target == {"platform": "linux"}:
        return True
    return (target.keys() == {"platform", "distribution"} and target["platform"] == "wsl2"
            and isinstance(target["distribution"], str) and DISTRIBUTION.fullmatch(target["distribution"]))


def observed_target():
    """Read the supervisor's environment inside the selected scope, before bwrap clears it."""
    code = "VERIFY_SHELL_TARGET_UNCONFIRMED"
    require(platform.system() == "Linux", code)
    release = platform.release()
    require(guest.safe_text(release, 256) and re.match(r"[0-9]+\.[0-9]+", release), code)
    name = os.environ.get("WSL_DISTRO_NAME")
    if WSL2_KERNEL.search(release):
        require(isinstance(name, str) and DISTRIBUTION.fullmatch(name), "VERIFY_SHELL_DISTRIBUTION_UNCONFIRMED")
        return {"platform": "wsl2", "distribution": name}
    # WSL1, ambiguous kernels and a WSL claim on a generic Linux kernel cannot
    # establish either target. Never fill in a missing name from the request.
    require(not re.search(r"microsoft|wsl", release, re.IGNORECASE)
            and name is None and "WSL_INTEROP" not in os.environ, code)
    return {"platform": "linux"}


def checked_target(selected):
    observed = observed_target()
    require(observed == selected, "VERIFY_SHELL_TARGET_MISMATCH")
    return observed


def validate(request):
    code = "VERIFY_PACKET_INVALID"
    require(isinstance(request, dict) and request.keys() == set(FIELDS) | {
        "runId", "runtime", "source", "commandBase64", "target",
    }, code)
    require(valid_target(request["target"]), code)
    require(request["recipe"] == RECIPE and type(request["interactive"]) is bool
            and guest.absolute_file(request["runtime"]), code)
    for key in ("runId", "runtimeSha256", "commandSha256"):
        require(guest.safe_text(request[key], 64) and guest.HEX.fullmatch(request[key]), code)
    require(guest.safe_text(request["revision"], 64) and guest.GIT_OID.fullmatch(request["revision"])
            and guest.safe_text(request["policyDigest"], 64)
            and re.fullmatch("[a-fA-F0-9]{64}", request["policyDigest"]), code)
    if request["timeoutMs"] is not None:
        require(guest.number(request["timeoutMs"], 1, 2**53 - 1), code)
    guest.validate_archive(request["source"], guest.MAX_SOURCE)
    require(guest.number(request["sourceBytes"], 1024, guest.MAX_SOURCE)
            and request["sourceBytes"] == request["source"]["bytes"], code)
    limits = {k: v for k, v in guest.SCRIPT_LIMITS.items() if k != "heapMiB"}
    limits.update(commandBytes=COMMAND_BYTES, inputBytes=INPUT_BYTES,
                  stdin="pipe" if request["interactive"] else "closed")
    actual = request["limits"]
    require(actual == limits and all(type(actual[k]) is type(v) for k, v in limits.items()),
            "VERIFY_SHELL_LIMITS_INVALID")
    command = decode_text(request["commandBase64"], COMMAND_BYTES, code)
    require(command and "\0" not in command, code)
    require(hashlib.sha256(command.encode("utf-8")).hexdigest() == request["commandSha256"],
            "VERIFY_COMMAND_DIGEST_MISMATCH")
    return command


def stage_tool(source, target, check):
    """Only the fixed Linux system binaries enter /bin. Do not copy file privileges or xattrs."""
    code = "VERIFY_SHELL_UNAVAILABLE" if target.name == "sh" else "VERIFY_SHELL_TOOL_UNAVAILABLE"
    digest = hashlib.sha256()
    count = 0
    try:
        check()
        path = source.resolve(strict=True)
        require(path.parent in (Path("/bin"), Path("/usr/bin")), code)
        with guest.open_regular(path) as original, target.open("xb") as private:
            info = os.fstat(original.fileno())
            require(info.st_uid == 0 and info.st_mode & stat.S_IXUSR and not info.st_mode & 0o6022
                    and 0 < info.st_size <= guest.MAX_RUNTIME, code)
            while chunk := original.read(guest.BLOCK):
                check()
                if not count:
                    require(chunk.startswith(b"\x7fELF"), code)
                count += len(chunk)
                require(count <= info.st_size, code)
                digest.update(chunk)
                private.write(chunk)
            require(count == info.st_size and guest.archive_identity(info) ==
                    guest.archive_identity(os.fstat(original.fileno())), code)
        target.chmod(0o500)
    except OSError:
        raise ValueError(code) from None
    return {"sha256": digest.hexdigest(), "bytes": count}


def observed_limits(scope):
    """Report kernel cgroup limits of this run and the supervisor's effective Linux UID."""
    quota, period = map(int, scope.read("cpu.max").split())
    memory = int(scope.read("memory.max"))
    swap = int(scope.read("memory.swap.max"))
    tasks = int(scope.read("pids.max"))
    limits = guest.SCRIPT_LIMITS
    require(0 < memory <= limits["memoryBytes"] and swap == 0 and 0 < tasks <= limits["tasks"]
            and 0 < quota * 100 <= limits["cpuQuotaPercent"] * period and os.getuid() == os.geteuid() > 0,
            "VERIFY_RESOURCE_SCOPE_UNAVAILABLE")
    return {"memoryBytes": memory, "swapBytes": swap, "tasks": tasks,
            "cpuQuotaMicros": quota, "cpuPeriodMicros": period, "uid": os.geteuid()}


def stage(request, command, directory, node, scope, owner):
    workspace = guest.Workspace(directory / "workspace", owner.check)
    workspace.root.mkdir()
    workspace.stage_archive(request["source"], dependencies=False)
    tools = directory / "bin"
    tools.mkdir()
    identity = stage_tool(Path("/bin/sh"), tools / "sh", owner.check)
    for name in TOOLS:
        stage_tool(Path("/usr/bin") / name, tools / name, owner.check)
    evidence = {"interpreter": {"name": "sh", "path": "/bin/sh", **identity},
                "isolation": observed_limits(scope)}
    (tools / ".observe.cjs").write_text(OBSERVER, encoding="ascii")
    os.mkfifo(tools / ".release", 0o600)
    args = guest.sandbox(node) + [
        "--size", str(guest.SCRIPT_LIMITS["tmpBytes"]), "--tmpfs", "/tmp",
        "--ro-bind", str(tools), "/bin", "--ro-bind", str(workspace.root), "/workspace",
        "--remount-ro", "/", "--chdir", "/workspace",
        "--setenv", "HOME", "/tmp", "--setenv", "TMPDIR", "/tmp", "--setenv", "PATH", "/tools:/bin",
        "--setenv", "TZ", "UTC", "--setenv", "NO_COLOR", "1",
        "--", "/bin/sh", "-c", BOOTSTRAP, "sh", command, os.readlink("/proc/self/ns/net"),
    ]
    return args, evidence


def read_launcher(pipe, owner):
    code = "VERIFY_SHELL_LAUNCHER_UNCONFIRMED"
    deadline = time.monotonic() + guest.PROBE_SECONDS
    if owner.deadline is not None:
        deadline = min(deadline, owner.deadline)
    record = bytearray()
    owner.watch.register(pipe, selectors.EVENT_READ, "launcher")
    try:
        while len(record) < 2048:
            owner.check()
            remaining = deadline - time.monotonic()
            require(remaining > 0, code)
            ready = owner.watch.select(remaining)
            if not any(key.data == "launcher" for key, _ in ready):
                continue
            chunk = os.read(pipe.fileno(), 2048)
            require(chunk and len(record) + len(chunk) <= 2048, code)
            record.extend(chunk)
            if b"\n" in record:
                require(record.count(b"\n") == 1 and record.endswith(b"\n"), code)
                return guest.parse_json(record)
    finally:
        owner.watch.unregister(pipe)
    raise ValueError(code)


def checked_launcher(observed, isolation, interactive):
    expected = {
        "uid": isolation["uid"], "cwd": "/workspace", "stdin": "pipe" if interactive else "closed",
        "workspaceReadOnly": True, "tmpBytes": guest.SCRIPT_LIMITS["tmpBytes"],
        "networkNamespaceIsolated": True, "loopbackOnly": True, "capabilitiesDropped": True,
    }
    require(observed == expected and isolation["uid"] > 0
            and all(type(observed[k]) is type(v) for k, v in expected.items()),
            "VERIFY_SHELL_ISOLATION_UNCONFIRMED")
    return observed


class InputPipe:
    """One nonblocking writer, driven only by control and writable selector events."""

    def __init__(self, run_id, process, watch):
        self.run_id = run_id
        self.process = process
        self.pipe = process.stdin
        self.watch = watch
        self.partial = bytearray()
        self.seen = set()
        self.active = None
        self.watching = False
        self.closed = False
        self.data = b""
        self.offset = 0
        self.eof = False
        os.set_blocking(self.pipe.fileno(), False)

    def receive(self, data):
        self.partial.extend(data)
        while b"\n" in self.partial:
            line, _, self.partial = self.partial.partition(b"\n")
            if line == b"stop":
                self.revoke()
                return False
            require(len(line) < CONTROL_LIMIT, "VERIFY_INPUT_INVALID")
            if not self.closed:
                self.request(guest.parse_json(line))
        require(len(self.partial) < CONTROL_LIMIT, "VERIFY_INPUT_INVALID")
        # Resolve a standalone EOF only after any coalesced stop or cancellation.
        if self.active is not None and not self.data and not self.partial:
            self.write_ready()
        return True

    def request(self, frame):
        code = "VERIFY_INPUT_INVALID"
        require(isinstance(frame, dict) and frame.get("runId") == self.run_id, code)
        request_id = frame.get("requestId")
        require(guest.safe_text(request_id, 1024) and request_id.strip()
                and len(request_id.encode("utf-8")) <= 1024, code)
        keys = {"kind", "requestId", "runId"}
        if frame.get("kind") == "cancelInput":
            require(frame.keys() == keys and request_id in self.seen, code)
            if self.active == request_id:
                self.reject(closed=False)
            return
        require(frame.keys() == keys | {"data", "eof"} and frame["kind"] == "input"
                and self.active is None and request_id not in self.seen and type(frame["eof"]) is bool, code)
        data = decode_text(frame["data"], INPUT_BYTES, code).encode("utf-8")
        require(data or frame["eof"], code)
        self.seen.add(request_id)
        self.active = request_id
        self.eof = frame["eof"]
        self.data = data
        self.offset = 0
        if data:
            self.watch.register(self.pipe, selectors.EVENT_WRITE, "input")
            self.watching = True

    def clear(self):
        self.active = None
        self.data = b""
        self.offset = 0
        self.eof = False
        if self.watching:
            self.watching = False
            self.watch.unregister(self.pipe)

    def revoke(self):
        # Retire the writer without delivering EOF to a live shell or descendant.
        self.closed = True
        self.partial.clear()
        self.seen.clear()
        self.clear()

    def close(self):
        # Only an explicitly requested EOF or verified whole-scope teardown closes the writer.
        self.revoke()
        if self.pipe is not None:
            pipe, self.pipe = self.pipe, None
            pipe.close()

    def reject(self, *, closed):
        request_id = self.active
        if closed:
            self.revoke()
        else:
            self.clear()
        guest.send("inputRejected", self.run_id, requestId=request_id, closed=closed)

    def write_ready(self):
        if self.active is None or self.closed:
            return
        if self.process.poll() is not None:
            self.reject(closed=True)
            return
        if self.data:
            try:
                self.offset += os.write(self.pipe.fileno(), memoryview(self.data)[self.offset:])
            except BlockingIOError:
                return
            except OSError:
                self.reject(closed=True)
                return
            if self.offset < len(self.data):
                return
        request_id, data, eof = self.active, self.data, self.eof
        if eof:
            self.close()
        else:
            self.clear()
        guest.send("inputAck", self.run_id, requestId=request_id, bytes=len(data), eof=eof,
                   sha256=hashlib.sha256(data).hexdigest())


class Shell:
    fields = FIELDS
    owner = None
    port = None
    wake = None
    previous = None

    def validate(self, request):
        self.command = validate(request)
        require(os.getuid() == os.geteuid() > 0, "VERIFY_RESOURCE_SCOPE_UNAVAILABLE")
        self.target = request["target"]
        checked_target(self.target)
        self.interactive = request["interactive"]
        self.run_id = request["runId"]

    def stage(self, request, directory, node, scope, owner):
        args, self.evidence = stage(request, self.command, directory, node, scope, owner)
        self.gate = directory / "bin" / ".release"
        return args

    def attach(self, process, owner):
        self.owner = owner
        # A signal wakes even an indefinite selector wait. No periodic stdin checks.
        self.wake = os.pipe2(os.O_NONBLOCK | os.O_CLOEXEC)
        self.previous = signal.set_wakeup_fd(self.wake[1])
        owner.watch.register(self.wake[0], selectors.EVENT_READ, "signal")
        gate = os.open(self.gate, os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
        try:
            self.evidence["launcher"] = checked_launcher(
                read_launcher(process.stdout, owner), self.evidence["isolation"], self.interactive)
            if self.interactive:
                self.port = InputPipe(self.run_id, process, owner.watch)
            self.gate.unlink()
            self.evidence["observedTarget"] = checked_target(self.target)
            owner.check()
            require(os.write(gate, b"\1") == 1, "VERIFY_SHELL_LAUNCHER_UNCONFIRMED")
        finally:
            os.close(gate)
        if self.port:
            owner.channel = self.port

    def revoke(self):
        if self.port:
            self.port.revoke()

    def drain_and_close(self, scope, process):
        # Keep the write end alive through signals, launcher exit and descendant reaping.
        # This also covers a failed attach before the input port owns process.stdin.
        failure = None
        try:
            scope.cleanup(process)
        except (OSError, ValueError, RuntimeError) as exc:
            # If scope inspection failed, terminate the owned bwrap launcher and
            # require a fresh scope drain. Never certify a failed cleanup.
            if process.poll() is None:
                process.kill()
            process.wait(timeout=guest.DRAIN_GRACE)
            scope.cleanup(process)
            failure = exc
        if self.port:
            self.port.close()
        elif process.stdin is not None:
            process.stdin.close()
        if failure:
            raise failure

    def shutdown(self, scope, process):
        try:
            try:
                self.revoke()
            finally:
                self.drain_and_close(scope, process)
        finally:
            self.release()

    def release(self):
        try:
            self.revoke()
            if self.owner is not None and self.owner.channel is self.port:
                self.owner.channel = None
        finally:
            if self.wake:
                if self.previous is not None:
                    signal.set_wakeup_fd(self.previous)
                if self.wake[0] in self.owner.watch.get_map():
                    self.owner.watch.unregister(self.wake[0])
                for fd in self.wake:
                    os.close(fd)
                self.wake = None


if __name__ == "__main__":
    sys.exit(guest.main(shell=Shell()))
