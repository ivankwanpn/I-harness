"""Trusted Linux supervisor for Vitest, runtime probes and pinned Node scripts.

The framework report is produced in the same sandbox as the project. Its
contents are claims by that execution, even when they agree with the observed
native exit. Only the supervisor observes the streams, exit and scope drain.
"""

import base64
import codecs
from collections import deque
import hashlib
import json
import os
from pathlib import Path
import re
import resource
import selectors
import signal
import stat
import subprocess
import sys
import sysconfig
import tarfile
import tempfile
import time

RECIPE = "vitest:run-v1"
PROBE = "vitest:runtime-v1"
SCRIPT = "node:script-v1"
PROBE_SECONDS = 10
MAX_PROBE_OUTPUT = 1024
BLOCK = 1024 * 1024
MAX_HEADER = 64 * 1024
MAX_SOURCE = 256 * BLOCK
MAX_DEPENDENCIES = 2 * 1024 * BLOCK
MAX_RUNTIME = 256 * BLOCK
MAX_ENTRIES = 200_000
MAX_REPORT = 8 * BLOCK
MAX_OUTPUT = BLOCK
PREVIEW = 2048
PREVIEW_GAP = "\n… [output omitted] …\n"
MAX_FAILURE_BYTES = 40 * 1024
EXIT_GRACE = 2
DRAIN_GRACE = 5
BWRAP = "/usr/bin/bwrap"
DIR, FILE, LINK = tarfile.DIRTYPE, tarfile.REGTYPE, tarfile.SYMTYPE
ZERO_BLOCK = bytes(tarfile.BLOCKSIZE)
HEX = re.compile(r"[0-9a-f]{64}")
GIT_OID = re.compile(r"(?:[0-9a-f]{40}|[0-9a-f]{64})")
VERSION = re.compile(r"(0|[1-9][0-9]{0,4})\.(0|[1-9][0-9]{0,4})\.(0|[1-9][0-9]{0,4})(?:[-+][0-9A-Za-z.+-]+)?")
TEXT_CONTROL = re.compile(r"[\x00-\x1f\x7f-\x9f\ud800-\udfff]")
DIAGNOSTIC_CONTROL = re.compile(r"[\x00-\x08\x0b-\x1f\x7f-\x9f\ud800-\udfff]")
UNDECODED_C1 = re.compile(r"[\udc80-\udc9f]")
PAX_KEYS = {"path", "linkpath", "size", "uid", "gid", "uname", "gname",
            "atime", "mtime", "ctime", "charset", "hdrcharset", "comment"}
FIELDS = ("recipe", "revision", "runtimeSha256", "packageDir", "script", "entry",
          "vitestVersion", "config", "projects", "filters", "timeoutMs")
SCRIPT_FIELDS = ("recipe", "revision", "runtimeSha256", "entry", "sourceBytes", "limits", "timeoutMs")
SCRIPT_LIMITS = {
    "sourceBytes": MAX_SOURCE, "streamBytes": MAX_OUTPUT, "memoryBytes": 768 * BLOCK,
    "swapBytes": 0, "tasks": 96, "cpuQuotaPercent": 150, "tmpBytes": 64 * BLOCK,
    "heapMiB": 192, "defaultTimeoutMs": None, "network": "isolated", "workspace": "read-only",
    "stdin": "closed",
}


def require(condition, code):
    if not condition:
        raise ValueError(code)


def safe_text(value, limit=4096):
    return isinstance(value, str) and 0 < len(value) <= limit and not TEXT_CONTROL.search(value)


def path_parts(value, *, archive=False):
    if archive:
        require(value and not value.startswith("/"), "VERIFY_PATH_INVALID")
        while value.startswith("./"):
            value = value[2:]
        if value == ".":
            value = ""
        value = value.removesuffix("/")
        if not value:
            return ()
    require(safe_text(value) and not any(char in value for char in "\\:"), "VERIFY_PATH_INVALID")
    parts = tuple(value.split("/"))
    require(all(part.lower() not in ("", ".", "..", ".git")
            and len(part.encode("utf-8")) <= 255 for part in parts), "VERIFY_PATH_INVALID")
    return parts


def json_object(pairs):
    result = {}
    for key, value in pairs:
        require(key not in result, "VERIFY_JSON_DUPLICATE_KEY")
        result[key] = value
    return result


def invalid_constant(_value):
    raise ValueError("VERIFY_JSON_INVALID")


def parse_json(data):
    return json.loads(data.decode("utf-8"), object_pairs_hook=json_object, parse_constant=invalid_constant)


def number(value, minimum, maximum):
    return type(value) is int and minimum <= value <= maximum


def absolute_file(value):
    return safe_text(value) and value.startswith("/") and not value.endswith("/")


def validate_archive(image, limit):
    require(isinstance(image, dict) and image.keys() == {"file", "sha256", "bytes"}
            and absolute_file(image["file"]) and safe_text(image["sha256"], 64)
            and HEX.fullmatch(image["sha256"]) and number(image["bytes"], 1024, limit)
            and image["bytes"] % tarfile.BLOCKSIZE == 0, "VERIFY_PACKET_INVALID")


def validate_request(request):
    code = "VERIFY_PACKET_INVALID"
    base = {"recipe", "runId", "runtime", "runtimeSha256"}
    require(isinstance(request, dict) and base <= request.keys() and absolute_file(request["runtime"]), code)
    for key in ("runId", "runtimeSha256"):
        require(safe_text(request[key], 64) and HEX.fullmatch(request[key]), code)
    if request["recipe"] == PROBE:
        require(request.keys() == base, code)
        return
    if request["recipe"] == SCRIPT:
        require(request.keys() == base | set(SCRIPT_FIELDS) | {"source"}, code)
        require(safe_text(request["revision"], 64) and GIT_OID.fullmatch(request["revision"]), code)
        if request["timeoutMs"] is not None:
            require(number(request["timeoutMs"], 1, 2**53 - 1), code)
        entry = request["entry"]
        require("node_modules" not in path_parts(entry) and entry.endswith(".mjs")
                and not entry[0].isspace() and not entry.startswith("-"), code)
        limits = request["limits"]
        require(limits == SCRIPT_LIMITS and all(type(limits[k]) is type(v) for k, v in SCRIPT_LIMITS.items()),
                "VERIFY_SCRIPT_LIMITS_INVALID")
        validate_archive(request["source"], MAX_SOURCE)
        require(number(request["sourceBytes"], 1024, MAX_SOURCE)
                and request["sourceBytes"] == request["source"]["bytes"], code)
        return
    require(request["recipe"] == RECIPE, "VERIFY_UNKNOWN_RECIPE")
    required = base | set(FIELDS) | {"source", "dependencies"}
    require(required - {"config", "timeoutMs"} <= request.keys() <= required | {"allowedLibc"}, code)
    if "allowedLibc" in request:
        allowed = request["allowedLibc"]
        require(isinstance(allowed, list) and all(item in ("glibc", "musl") for item in allowed), code)
    for key, pattern in (("revision", GIT_OID), ("vitestVersion", VERSION)):
        require(safe_text(request[key], 128) and pattern.fullmatch(request[key]), code)
    require(safe_text(request["script"], 512), code)
    major, minor, _ = map(int, VERSION.fullmatch(request["vitestVersion"]).groups())
    require(major >= 4 or (major, minor) == (3, 2), "VERIFY_VITEST_VERSION")
    if request["packageDir"] != ".":
        require("node_modules" not in path_parts(request["packageDir"]), code)
    path_parts(request["entry"])
    if request.setdefault("config", None) is not None:
        path_parts(request["config"])
    if request.setdefault("timeoutMs", None) is not None:
        require(number(request["timeoutMs"], 1, 2**53 - 1), code)

    for key, limit in (("source", MAX_SOURCE), ("dependencies", MAX_DEPENDENCIES)):
        validate_archive(request[key], limit)
    for key in ("projects", "filters"):
        items = request[key]
        require(isinstance(items, list)
                and all(safe_text(item, 512) and not item.startswith("-") for item in items), code)


def open_regular(path, *, buffering=-1):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    try:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode), "VERIFY_INPUT_NOT_REGULAR")
        return os.fdopen(fd, "rb", buffering=buffering)
    except BaseException:
        os.close(fd)
        raise


def copy_verified_runtime(source, target, digest, check):
    check()
    hash_state = hashlib.sha256()
    with open_regular(source) as original, target.open("xb") as private:
        length = os.fstat(original.fileno()).st_size
        require(length <= MAX_RUNTIME, "VERIFY_IMAGE_SIZE_MISMATCH")
        count = 0
        while chunk := original.read(BLOCK):
            check()
            count += len(chunk)
            require(count <= length, "VERIFY_IMAGE_SIZE_MISMATCH")
            hash_state.update(chunk)
            private.write(chunk)
        require(count == length, "VERIFY_IMAGE_SIZE_MISMATCH")
    require(hash_state.hexdigest() == digest, "VERIFY_IMAGE_DIGEST_MISMATCH")


class ArchiveRead:
    """Hash the same sequential bytes returned to the archive parser."""

    def __init__(self, read, image):
        self.read_input = read
        self.size = image["bytes"]
        self.expected = image["sha256"]
        self.digest = hashlib.sha256()
        self.count = 0
        self.eof = False

    def read(self, length):
        if length == 0:
            return b""
        # Bound input even if a file grows. Allow one extra byte to check for EOF.
        data = self.read_input(min(length, self.size - self.count + 1))
        self.eof = not data
        self.count += len(data)
        require(self.count <= self.size, "VERIFY_IMAGE_SIZE_MISMATCH")
        self.digest.update(data)
        return data

    def verify(self):
        require(self.eof and self.count == self.size, "VERIFY_IMAGE_SIZE_MISMATCH")
        require(self.digest.hexdigest() == self.expected, "VERIFY_IMAGE_DIGEST_MISMATCH")


def archive_identity(info):
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def verify_archive_identity(path, fd, identity):
    try:
        named = os.stat(path, follow_symlinks=False)
        opened = os.fstat(fd)
    except OSError:
        raise ValueError("VERIFY_IMAGE_CHANGED") from None
    require(archive_identity(named) == archive_identity(opened) == identity, "VERIFY_IMAGE_CHANGED")


def exact_read(stream, length):
    data = stream.read(length)
    require(len(data) == length, "VERIFY_ARCHIVE_TRUNCATED")
    return data


def tar_payload(stream, length, check, destination):
    while length:
        check()
        data = exact_read(stream, min(length, BLOCK))
        destination.write(data)
        length -= len(data)


def tar_padding(stream, length):
    require(not any(exact_read(stream, -length % tarfile.BLOCKSIZE)), "VERIFY_ARCHIVE_INVALID")


def pax_records(data):
    values = {}
    while data:
        end = data.find(b" ", 0, 12)
        require(end > 0 and data[:end].isdigit(), "VERIFY_PAX_INVALID")
        length = int(data[:end])
        require(end + 2 < length <= len(data) and data[length - 1] == 10, "VERIFY_PAX_INVALID")
        key, delimiter, value = data[end + 1:length - 1].partition(b"=")
        key = key.decode("ascii")
        require(delimiter and key in PAX_KEYS and key not in values, "VERIFY_PAX_UNSUPPORTED")
        values[key] = value.decode("utf-8")
        data = data[length:]
        require(len(values) <= len(PAX_KEYS), "VERIFY_PAX_INVALID")
    return values


def tar_headers(stream, check):
    """Read POSIX headers without tarfile's implicit extension or extraction handling."""
    local_values = None
    for _ in range(MAX_ENTRIES * 2 + 1):
        check()
        block = exact_read(stream, tarfile.BLOCKSIZE)
        if block == ZERO_BLOCK:
            require(local_values is None and exact_read(stream, tarfile.BLOCKSIZE) == ZERO_BLOCK,
                    "VERIFY_ARCHIVE_INVALID")
            while tail := stream.read(BLOCK):
                check()
                require(not any(tail), "VERIFY_ARCHIVE_TRAILING_DATA")
            return
        require(block[257:265] == tarfile.POSIX_MAGIC, "VERIFY_ARCHIVE_FORMAT")
        try:
            member = tarfile.TarInfo.frombuf(block, "utf-8", "strict")
        except (tarfile.HeaderError, UnicodeError):
            raise ValueError("VERIFY_ARCHIVE_INVALID") from None
        if member.type in (tarfile.XHDTYPE, tarfile.XGLTYPE):
            require(local_values is None and number(member.size, 1, BLOCK), "VERIFY_PAX_INVALID")
            values = pax_records(exact_read(stream, member.size))
            tar_padding(stream, member.size)
            if member.type == tarfile.XHDTYPE:
                local_values = values
            else:
                # Global metadata is common in git archive. Names and sizes are per-entry.
                require(not ({"path", "linkpath", "size"} & values.keys()), "VERIFY_PAX_UNSUPPORTED")
            continue
        values = local_values or {}
        local_values = None
        if "size" in values:
            require(re.fullmatch(r"[0-9]{1,11}", values["size"]), "VERIFY_PAX_INVALID")
            member.size = int(values["size"])
        member.name = values.get("path", member.name)
        member.linkname = values.get("linkpath", member.linkname)
        require(number(member.size, 0, MAX_DEPENDENCIES), "VERIFY_ARCHIVE_INVALID")
        yield member
        tar_padding(stream, member.size)
    raise ValueError("VERIFY_ARCHIVE_TOO_LARGE")


class Workspace:
    def __init__(self, root, check):
        self.root = root
        self.check = check
        self.kinds = {(): DIR}
        self.source = set()
        self.links = {}

    def stage_archive(self, image, *, dependencies):
        path = image["file"]
        self.check()
        with open_regular(path, buffering=128 * 1024) as archive:
            fd = archive.fileno()
            info = os.fstat(fd)
            identity = archive_identity(info)
            require(info.st_size == image["bytes"], "VERIFY_IMAGE_SIZE_MISMATCH")
            verify_archive_identity(path, fd, identity)
            # Preflight reads the descriptor directly. Start extraction with the
            # buffered reader unused so it cannot replay cached preflight bytes.
            preflight = ArchiveRead(lambda length: os.read(fd, length), image)
            while preflight.read(BLOCK):
                self.check()
            preflight.verify()
            verify_archive_identity(path, fd, identity)
            os.lseek(fd, 0, os.SEEK_SET)

            extracted = ArchiveRead(archive.read, image)
            self.extract(extracted, dependencies=dependencies)
            self.check()
            extracted.verify()
            verify_archive_identity(path, fd, identity)
        if not dependencies:
            self.source = set(self.kinds)

    def extract(self, stream, *, dependencies):
        explicit = set()
        for member in tar_headers(stream, self.check):
            kind = FILE if member.type == tarfile.AREGTYPE else member.type
            require(kind in (DIR, FILE) or (dependencies and kind == LINK), "VERIFY_ARCHIVE_MEMBER_TYPE")
            require(kind == FILE or member.size == 0, "VERIFY_ARCHIVE_INVALID")
            parts = path_parts(member.name, archive=True)
            require(parts or kind == DIR, "VERIFY_PATH_INVALID")
            require(parts not in explicit, "VERIFY_ARCHIVE_DUPLICATE")
            explicit.add(parts)
            require(len(explicit) <= MAX_ENTRIES, "VERIFY_ARCHIVE_TOO_LARGE")
            if not parts:
                continue
            if dependencies:
                self.check_dependency_path(parts)
            self.add(parts, kind)
            if kind == LINK:
                self.links[parts] = self.link_parts(member.linkname)
            elif kind == FILE:
                target = self.root.joinpath(*parts)
                # Only directory entries exist in ancestor positions. Links are created last.
                with target.open("xb") as output:
                    tar_payload(stream, member.size, self.check, output)
                target.chmod(0o700 if member.mode & 0o111 else 0o600)

    def check_dependency_path(self, parts):
        require("node_modules" in parts, "VERIFY_DEPENDENCY_PATH")
        base = parts[:parts.index("node_modules")]
        require(not base or (base + ("package.json",) in self.source
                             and self.kinds.get(base + ("package.json",)) == FILE), "VERIFY_DEPENDENCY_PATH")
        require(parts not in self.source, "VERIFY_DEPENDENCY_COLLISION")

    def add(self, parts, kind):
        require(self.kinds.get(parts) is None or self.kinds[parts] == kind == DIR, "VERIFY_ARCHIVE_COLLISION")
        for depth in range(1, len(parts) + 1):
            prefix = parts[:depth]
            actual = self.kinds.get(prefix)
            needed = kind if depth == len(parts) else DIR
            if actual is None:
                self.kinds[prefix] = needed
                require(len(self.kinds) <= MAX_ENTRIES, "VERIFY_ARCHIVE_TOO_LARGE")
                if needed == DIR:
                    self.root.joinpath(*prefix).mkdir()
            else:
                require(actual == needed, "VERIFY_ARCHIVE_COLLISION")

    @staticmethod
    def link_parts(value):
        require(safe_text(value) and not value.startswith("/") and not any(c in value for c in "\\:"),
                "VERIFY_DEPENDENCY_LINK")
        parts = tuple(value.split("/"))
        require(all(part.lower() != ".git" and len(part.encode("utf-8")) <= 255
                for part in parts), "VERIFY_DEPENDENCY_LINK")
        # Preserve a trailing slash's directory requirement via a final dot.
        return tuple(part or "." for part in parts)

    def resolve(self, parts, *, missing=False):
        """Resolve only the manifest, including POSIX '..' after symlink expansion."""
        pending = deque(parts)
        resolved = ()
        hops = 0
        while pending:
            require(self.kinds[resolved] == DIR, "VERIFY_DEPENDENCY_LINK")
            part = pending.popleft()
            if part == ".":
                continue
            if part == "..":
                require(resolved, "VERIFY_DEPENDENCY_LINK")
                resolved = resolved[:-1]
                continue
            probe = resolved + (part,)
            kind = self.kinds.get(probe)
            if kind is None and missing and not hops:
                return None
            require(kind is not None, "VERIFY_DEPENDENCY_LINK")
            if kind == LINK:
                hops += 1
                require(hops <= 40, "VERIFY_DEPENDENCY_LINK")
                pending.extendleft(reversed(self.links[probe]))
            else:
                resolved = probe
        return resolved

    def finish_links(self):
        for parts in self.links:
            self.check()
            self.resolve(parts)
        for parts, target in self.links.items():
            self.check()
            self.root.joinpath(*parts).symlink_to("/".join(target))

    def verified_bin(self, request):
        package = () if request["packageDir"] == "." else path_parts(request["packageDir"])
        manifest_path = package + ("package.json",)
        require(manifest_path in self.source and self.kinds.get(manifest_path) == FILE, "VERIFY_PACKAGE_DIRECTORY")
        if request["config"] is not None:
            config = path_parts(request["config"])
            require(config in self.source and self.kinds.get(config) == FILE, "VERIFY_CONFIG_PATH")

        # Look up node_modules/vitest from the selected package up to the workspace root.
        # First match wins; a conflicting nearer package must not silently select a farther bin.
        for depth in range(len(package), -1, -1):
            candidate = package[:depth] + ("node_modules", "vitest")
            resolved = self.resolve(candidate, missing=True)
            if resolved is not None:
                break
        else:
            raise ValueError("VERIFY_VITEST_NOT_FOUND")
        require(self.kinds[resolved] == DIR and resolved not in self.source, "VERIFY_VITEST_PACKAGE")

        descriptor = self.resolve(resolved + ("package.json",))
        require(self.kinds[descriptor] == FILE and descriptor not in self.source
                and descriptor[:len(resolved)] == resolved, "VERIFY_VITEST_PACKAGE")
        with open_regular(self.root.joinpath(*descriptor)) as data:
            raw = data.read(BLOCK + 1)
        require(len(raw) <= BLOCK, "VERIFY_VITEST_PACKAGE")
        manifest = parse_json(raw)
        require(isinstance(manifest, dict) and manifest.get("name") == "vitest"
                and manifest.get("version") == request["vitestVersion"], "VERIFY_VITEST_PACKAGE")
        declaration = manifest.get("bin")
        if isinstance(declaration, dict):
            declaration = declaration.get("vitest")
        require(safe_text(declaration), "VERIFY_VITEST_BIN")
        bin_path = self.resolve(resolved + path_parts(declaration.removeprefix("./")))
        require(bin_path not in self.source and bin_path[:len(resolved)] == resolved
                and self.kinds[bin_path] == FILE and bin_path[-1].endswith((".mjs", ".cjs", ".js"))
                and bin_path == self.resolve(path_parts(request["entry"])), "VERIFY_VITEST_BIN")
        return "/workspace/" + "/".join(bin_path)


class Scope:
    def __init__(self, run_id):
        code = "VERIFY_RESOURCE_SCOPE_UNAVAILABLE"
        records = Path("/proc/self/cgroup").read_text().splitlines()
        path = next((line[3:] for line in records if line.startswith("0::/")), "")
        self.group = Path("/sys/fs/cgroup") / path.lstrip("/")
        try:
            require(self.group.name == "ih-neo-verify-" + run_id + ".scope", code)
            memory = int(self.read("memory.max"))
            pids = int(self.read("pids.max"))
            quota, period = map(int, self.read("cpu.max").split())
            require(0 < memory <= 768 * BLOCK and 0 < pids <= 96
                    and 0 < quota * 2 <= 3 * period and int(self.read("memory.swap.max")) == 0, code)
            require(not self.peers() and hasattr(os, "pidfd_open") and hasattr(signal, "pidfd_send_signal"), code)
        except (OSError, ValueError):
            raise ValueError(code) from None

    def read(self, file):
        return (self.group / file).read_text()

    def peers(self):
        require(int(dict(line.split() for line in self.read("cgroup.stat").splitlines())["nr_descendants"]) == 0,
                "VERIFY_SCOPE_DESCENDANTS")
        members = {int(pid) for pid in self.read("cgroup.procs").split()}
        require(os.getpid() in members, "VERIFY_SCOPE_MEMBERSHIP")
        return members - {os.getpid()}

    def stop(self, peers):
        for pid in peers:
            try:
                fd = os.pidfd_open(pid)
            except ProcessLookupError:
                continue
            try:
                if str(pid) in self.read("cgroup.procs").split():
                    signal.pidfd_send_signal(fd, signal.SIGKILL)
            except ProcessLookupError:
                pass
            finally:
                os.close(fd)

    def cleanup(self, process):
        deadline = time.monotonic() + DRAIN_GRACE
        while True:
            # Reap the launcher before reading cgroup membership.
            exited = process.poll() is not None
            peers = self.peers()
            if exited and not peers:
                return
            self.stop(peers)
            if time.monotonic() >= deadline:
                raise RuntimeError("VERIFY_DRAIN_UNCONFIRMED")
            time.sleep(0.02)


class InterruptedRun(Exception):
    pass


class Owner:
    def __init__(self, timeout_ms, watch):
        self.watch = watch
        self.watch.register(0, selectors.EVENT_READ, "owner")
        self.deadline = None if timeout_ms is None else time.monotonic() + timeout_ms / 1000
        self.reason = None
        self.signalled = False
        self.connected = True
        self.channel = None

    def on_signal(self, _signum, _frame):
        self.signalled = True

    def poll(self, *, readable=False):
        # A pending input (including explicit EOF) cannot win a race with withdrawal.
        if self.channel is not None and (self.signalled or self.reason is not None or
                                         (self.deadline is not None and time.monotonic() >= self.deadline)):
            self.channel.revoke()
        if self.connected and (readable or any(key.data == "owner" for key, _ in self.watch.select(0))):
            # Only a live interactive shell accepts framed input on the owner pipe.
            data = os.read(0, 4096)
            if not data or self.channel is None or not self.channel.receive(data):
                if self.channel is not None:
                    self.channel.revoke()
                self.watch.unregister(0)
                self.connected = False
        if self.signalled or not self.connected:
            self.reason = self.reason or "stopped"
        if self.deadline is not None and time.monotonic() >= self.deadline:
            self.reason = self.reason or "timeout"
        return self.reason

    def check(self):
        reason = self.poll()
        if reason:
            raise InterruptedRun(reason)


class DiagnosticFilter:
    """Remove terminal controls, carrying incomplete sequences across pipe reads."""

    def __init__(self):
        self.state = None

    def text(self, chunk):
        if self.state is None and not DIAGNOSTIC_CONTROL.search(chunk):
            return chunk
        chunk = UNDECODED_C1.sub(lambda match: chr(ord(match[0]) - 0xdc00), chunk)
        state = self.state
        visible = []
        for char in chunk:
            if char in "\r\n":
                # Recover at a line boundary if a producer left a sequence open.
                state = None
                if char == "\n":
                    visible.append(char)
            elif state == "string":
                if char == "\033":
                    state = "string-escape"
                elif char in "\a\x9c":
                    state = None
            elif state == "string-escape":
                state = None if char in "\\\a\x9c" else "string"
            elif char == "\033":
                state = "escape"
            elif char == "\x9b" or (state == "escape" and char == "["):
                state = "csi"
            elif char in "\x90\x98\x9d\x9e\x9f" or (state == "escape" and char in "]PX^_"):
                state = "string"
            elif state == "csi" and " " <= char <= "?":
                continue
            elif state in ("escape", "escape-intermediate") and " " <= char <= "/":
                state = "escape-intermediate"
            elif state is not None:
                state = None
            elif "\ud800" <= char <= "\udfff":
                visible.append("\ufffd")
            elif char == "\t" or (" " <= char and not "\x7f" <= char <= "\x9f"):
                visible.append(char)
        self.state = state
        return "".join(visible)


class RawStream:
    def __init__(self):
        self.digest = hashlib.sha256()
        self.total = 0
        self.eof = False

    def read(self, fd):
        chunk = os.read(fd, 65536)
        self.digest.update(chunk)
        self.total += len(chunk)
        self.eof = not chunk
        return chunk

    def observation(self):
        return {"eof": self.eof, "bytes": self.total, "sha256": self.digest.hexdigest()}


class ScriptStream(RawStream):
    """Drain and hash the entire pipe, returning only the prefix sent to the host."""

    def __init__(self):
        super().__init__()
        self.retained = 0
        self.retained_digest = hashlib.sha256()

    def read(self, fd):
        chunk = super().read(fd)
        prefix = chunk[:MAX_OUTPUT - self.retained]
        self.retained_digest.update(prefix)
        self.retained += len(prefix)
        return prefix

    def observation(self):
        return {**super().observation(), "retainedBytes": self.retained,
                "retainedSha256": self.retained_digest.hexdigest(), "truncated": self.retained < self.total}


class Stream(RawStream):
    def __init__(self):
        super().__init__()
        self.decoder = codecs.getincrementaldecoder("utf-8")(errors="surrogateescape")
        self.display = DiagnosticFilter()
        self.head = bytearray()
        self.tail = bytearray()
        self.visible_bytes = 0

    def read(self, fd):
        chunk = super().read(fd)
        visible = self.display.text(self.decoder.decode(chunk, final=self.eof)).encode("utf-8")
        self.visible_bytes += len(visible)
        head_size = PREVIEW - len(self.head)
        self.head.extend(visible[:head_size])
        if len(visible) > head_size:
            self.tail.extend(visible[max(head_size, len(visible) - PREVIEW):])
            del self.tail[:-PREVIEW]

    def preview(self, *, include_tail):
        if not include_tail or not self.tail:
            return self.head.decode("utf-8", "ignore")
        if self.visible_bytes <= len(self.head) + len(self.tail):
            return (self.head + self.tail).decode("utf-8")
        return PREVIEW_GAP.join(part.decode("utf-8", "ignore") for part in (self.head, self.tail))


def child_limits():
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    resource.setrlimit(resource.RLIMIT_FSIZE, (64 * BLOCK,) * 2)
    resource.setrlimit(resource.RLIMIT_NOFILE, (256, 256))


def sandbox(node):
    lib = "/usr/lib/" + sysconfig.get_config_var("MULTIARCH")
    args = [BWRAP, "--unshare-all", "--unshare-user", "--disable-userns", "--hostname", "ih-neo-vitest",
            "--cap-drop", "ALL", "--die-with-parent", "--new-session", "--clearenv",
            "--ro-bind", lib, lib, "--symlink", "usr/lib", "/lib"]
    if Path("/usr/lib64").is_dir():
        args += ["--ro-bind", "/usr/lib64", "/usr/lib64", "--symlink", "usr/lib64", "/lib64"]
    return args + ["--dev", "/dev", "--remount-ro", "/dev", "--proc", "/proc", "--remount-ro", "/proc",
                   "--ro-bind", str(node), "/tools/node"]


def command(request, workspace, node, entry, report, hosts):
    package_dir = "/workspace" if request["packageDir"] == "." else "/workspace/" + request["packageDir"]
    args = sandbox(node)
    args += ["--size", str(64 * BLOCK), "--tmpfs", "/tmp",
             "--ro-bind", str(hosts), "/etc/hosts", "--bind", str(workspace), "/workspace",
             "--bind", str(report), "/results/vitest.json", "--remount-ro", "/",
             "--chdir", package_dir, "--setenv", "HOME", "/tmp", "--setenv", "TMPDIR", "/tmp",
             "--setenv", "PATH", "/tools", "--setenv", "TZ", "UTC", "--setenv", "CI", "1",
             "--setenv", "NO_COLOR", "1",
             "--", "/tools/node", "--max-old-space-size=192", entry, "run", "--run", "--watch=false",
             "--reporter=json", "--outputFile=/results/vitest.json", "--passWithNoTests", "--maxWorkers=1",
             "--no-file-parallelism", "--maxConcurrency=1"]
    if request["config"] is not None:
        args.append("--config=/workspace/" + request["config"])
    args.extend("--project=" + project for project in request["projects"])
    args.extend(request["filters"])
    return args


def send(kind, run_id, **fields):
    line = json.dumps({"kind": kind, "runId": run_id, **fields}, ensure_ascii=False, separators=(",", ":"))
    sys.stdout.buffer.write(line.encode("utf-8", "backslashreplace") + b"\n")
    sys.stdout.buffer.flush()


class ScriptOutput:
    """Combine adjacent reads only. A stream change is an ordering boundary."""

    MAX_CHUNK = 65536
    FLUSH_SECONDS = 0.04

    def __init__(self, run_id):
        self.run_id = run_id
        self.sequence = 0
        self.stream = None
        self.pending = bytearray()
        self.deadline = None

    def append(self, name, data):
        if self.stream != name or len(self.pending) + len(data) > self.MAX_CHUNK:
            self.flush()
        self.stream = name
        self.pending.extend(data)
        if not self.sequence or len(self.pending) >= self.MAX_CHUNK:
            self.flush()
        elif self.deadline is None:
            # Never postpone a pending flush when new bytes keep arriving.
            self.deadline = time.monotonic() + self.FLUSH_SECONDS

    def flush(self):
        if not self.pending:
            return
        self.sequence += 1
        send("chunk", self.run_id, stream=self.stream, seq=self.sequence,
             data=base64.b64encode(self.pending).decode("ascii"))
        self.pending.clear()
        self.deadline = None


def run(scope, owner, run_id, args, streams, *, runtime_profile, script=False, shell=None):
    # The probe never publishes command lifecycle events or contributes to command streams.
    probing = runtime_profile is None
    output = ScriptOutput(run_id) if script else None
    limit = MAX_PROBE_OUTPUT if probing else MAX_OUTPUT
    probe_end = time.monotonic() + PROBE_SECONDS if probing else None
    owner.check()
    stdin = subprocess.PIPE if shell and shell.interactive else subprocess.DEVNULL
    process = subprocess.Popen(args, stdin=stdin, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                               env={"PATH": "/usr/bin:/bin"}, cwd="/", preexec_fn=child_limits)
    pidfd = None
    reason, drain_end, exit_seen, output_seen = None, None, None, False
    try:
        pidfd = os.pidfd_open(process.pid)
        watch = owner.watch
        if shell:
            shell.attach(process, owner)
        watch.register(pidfd, selectors.EVENT_READ, "exit")
        for name in streams:
            watch.register(getattr(process, name), selectors.EVENT_READ, name)
        if not probing:
            send("launched", run_id, runtimeProfile=runtime_profile, **(shell.evidence if shell else {}))
        while True:
            now = time.monotonic()
            if reason is None:
                reason = owner.poll()
            if reason is None and probing and now >= probe_end:
                reason = "probe-timeout"
            peers = scope.peers() if reason or exit_seen is not None else None
            if exit_seen is not None and not peers and all(stream.eof for stream in streams.values()):
                return reason or "natural-exit", process.returncode
            if reason is None and exit_seen is not None and now >= exit_seen + EXIT_GRACE:
                reason = "unconfirmed"
            if reason is not None:
                if shell:
                    shell.revoke()
                drain_end = drain_end or (now + DRAIN_GRACE)
                if now >= drain_end:
                    raise RuntimeError("VERIFY_DRAIN_UNCONFIRMED")
                scope.stop(peers if peers is not None else scope.peers())

            # The shell installs a signal wakeup fd. While live, only I/O, signals and
            # explicit deadlines wake its selector. During drainage recheck cgroup peers.
            wait = None if shell and reason is None and exit_seen is None else 0.05
            if reason is None and owner.deadline is not None:
                duration = max(0, owner.deadline - now)
                # Linux epoll accepts a signed 32-bit timeout in milliseconds.
                wait = min(duration, 2_147_483) if wait is None else min(wait, duration)
            if output and output.deadline is not None:
                remaining = output.deadline - time.monotonic()
                if reason or remaining <= 0:
                    output.flush()
                else:
                    wait = remaining if wait is None else min(wait, remaining)
            writable = False
            for key, _ in watch.select(wait):
                name = key.data
                if name == "owner":
                    withdrawal = owner.poll(readable=True)
                    reason = reason or withdrawal
                elif name == "signal":
                    os.read(key.fd, 4096)
                elif name == "input":
                    writable = True
                elif name == "exit":
                    exit_code = process.wait()
                    if shell:
                        shell.revoke()
                    if output:
                        output.flush()
                    if not probing:
                        send("exited", run_id, exitCode=exit_code)
                    watch.unregister(pidfd)
                    exit_seen = time.monotonic()
                else:
                    stream = streams[name]
                    chunk = stream.read(key.fd)
                    if stream.eof:
                        if output:
                            output.flush()
                        watch.unregister(key.fileobj)
                    else:
                        if not probing and not output_seen:
                            send("output", run_id)
                            output_seen = True
                        if output:
                            if chunk:
                                output.append(name, chunk)
                        elif stream.total > limit:
                            reason = reason or "output-limit"
            # Withdrawal and exit win over a simultaneous writable notification.
            if writable and reason is None and exit_seen is None:
                reason = owner.poll()
                if reason is None:
                    shell.port.write_ready()
    finally:
        try:
            if shell:
                shell.shutdown(scope, process)
            else:
                scope.cleanup(process)
        finally:
            if pidfd is not None:
                os.close(pidfd)
            process.stdout.close()
            process.stderr.close()


STATUSES = {"passed": "passed", "failed": "failed", "pending": "cancelled",
            "skipped": "skipped", "disabled": "skipped", "todo": "todo"}


def diagnostic_text(text, limit):
    sanitized = DiagnosticFilter().text(text[:4 * limit])
    return sanitized.encode("utf-8")[:limit].decode("utf-8", "ignore")


def reported_file(name):
    prefix = "/workspace/"
    if name.startswith(prefix):
        try:
            relative = name[len(prefix):]
            return "/".join(path_parts(relative))
        except ValueError:
            pass
    return None


def normalize_report(report, version, exit_code, check):
    code = "VERIFY_VITEST_REPORT_INVALID"
    require(isinstance(report, dict) and type(report.get("success")) is bool, code)
    files = report.get("testResults")
    require(isinstance(files, list), code)
    counts = {"tests": 0, **dict.fromkeys(STATUSES.values(), 0)}
    registered_files, failed_files = 0, 0
    failures = []
    failure_bytes = 0

    def failure(name, message, path=None, location=None, level="test"):
        nonlocal failure_bytes
        if len(failures) == 8:
            return
        entry = {"name": diagnostic_text(name, 512), "message": diagnostic_text(message, 1024), "level": level}
        if path is not None:
            entry["file"] = path
            # The structured location identifies the test declaration in its
            # own file. An assertion stack can point to a different file.
            if isinstance(location, dict) and number(location.get("line"), 1, 2**53 - 1):
                entry["line"] = location["line"]
                if number(location.get("column"), 1, 2**53 - 1):
                    entry["column"] = location["column"]
        size = len(json.dumps(entry, ensure_ascii=False, separators=(",", ":")).encode("utf-8")) + 1
        # Leave room for the echoed packet identity and both diagnostic previews.
        if failure_bytes + size <= MAX_FAILURE_BYTES:
            failures.append(entry)
            failure_bytes += size

    for file in files:
        check()
        require(isinstance(file, dict) and file.get("status") in ("passed", "failed")
                and isinstance(file.get("name"), str) and bool(file["name"])
                and isinstance(file.get("message"), str) and isinstance(file.get("assertionResults"), list), code)
        path = reported_file(file["name"])
        executed, failed = False, False
        for leaf in file["assertionResults"]:
            check()
            require(isinstance(leaf, dict) and isinstance(leaf.get("status"), str)
                    and leaf["status"] in STATUSES and isinstance(leaf.get("title"), str)
                    and isinstance(leaf.get("fullName"), str), code)
            status = STATUSES[leaf["status"]]
            counts["tests"] += 1
            counts[status] += 1
            executed |= status in ("passed", "failed")
            if status == "failed":
                failed = True
                messages = leaf.get("failureMessages")
                require(isinstance(messages, list) and all(isinstance(message, str) for message in messages), code)
                failure(leaf["fullName"], next(iter(messages), "Vitest reported a failed test."),
                        path, leaf.get("location"))
        if file["status"] == "failed":
            failed_files += 1
            if file["message"] or not failed:
                failure(file["name"], file["message"] or "Vitest reported a failed test file.", path, level="suite")
        else:
            require(not failed, code)
        registered_files += int(executed)

    # Pending leaves have not completed. Vitest's aggregate pending bucket
    # also includes skipped leaves (and can overlap todo on skipped suites).
    for field, expected in (("numTotalTests", counts["tests"]), ("numPassedTests", counts["passed"]),
                            ("numFailedTests", counts["failed"])):
        require(type(report.get(field)) is int and report[field] == expected, code)
    pending, todo = report.get("numPendingTests"), report.get("numTodoTests")
    require(number(pending, counts["cancelled"], counts["cancelled"] + counts["skipped"] + counts["todo"])
            and number(todo, counts["todo"], counts["todo"] + counts["skipped"])
            and pending + todo >= counts["cancelled"] + counts["skipped"] + counts["todo"], code)
    total_suites = report.get("numTotalTestSuites")
    suite_counts = [report.get(f"num{kind}TestSuites") for kind in ("Passed", "Failed", "Pending")]
    require(number(total_suites, len(files), MAX_REPORT)
            and all(number(count, 0, total_suites) for count in suite_counts)
            and sum(suite_counts) == total_suites, code)

    success = report["success"]
    require(not success or not (failed_files or suite_counts[1] or counts["failed"]), code)
    require(exit_code != 0 or success, code)
    # Unhandled errors or coverage thresholds can set exit 1 after the JSON
    # reporter considers all assertions successful. Preserve the native exit.
    if exit_code != 0 and not failures:
        failure("Vitest", "Vitest exited with an error. See stderr for diagnostics.", level="process")
    return {
        "success": success and exit_code == 0 and not counts["cancelled"],
        "version": version, "counts": counts,
        "registered": {"files": registered_files, "tests": counts["passed"] + counts["failed"],
                       "passed": counts["passed"]},
    }, failures


def collect_report(path, version, exit_code, check):
    try:
        check()
        with open_regular(path) as report:
            data = report.read(MAX_REPORT + 1)
        if not data:
            return None, [], "missing"
        require(len(data) <= MAX_REPORT and exit_code in (0, 1), "VERIFY_VITEST_REPORT_INVALID")
        summary, failures = normalize_report(parse_json(data), version, exit_code, check)
        return summary, failures, "valid"
    except (ValueError, OSError, RecursionError):
        return None, [], "invalid"


# Read the running Node's own values. A fresh challenge binds this response to
# the invocation instead of accepting a version banner or a replayed JSON line.
NODE_PROBE = r"""
const { platform, arch, versions, release } = process
const { node: version, modules } = versions
const { header, sharedObjects } = process.report.getReport()
if (release.name !== 'node' || process.execPath !== '/tools/node' ||
    process.version !== 'v' + version || header.nodejsVersion !== process.version ||
    header.platform !== platform || header.arch !== arch ||
    header.componentVersions.node !== version || header.componentVersions.modules !== modules)
  throw Error('Inconsistent Node runtime')
const glibc = typeof header.glibcVersionRuntime === 'string' &&
  /^[0-9]+\.[0-9]+(?:\.[0-9]+)?$/.test(header.glibcVersionRuntime)
const musl = Array.isArray(sharedObjects) && sharedObjects.some(path =>
  typeof path === 'string' && /(?:^|\/)(?:ld-musl-|libc\.musl-)[a-z0-9_+-]+\.so\.1$/.test(path))
const libc = glibc === musl ? 'unknown' : glibc ? 'glibc' : 'musl'
const facts = [platform, arch, version, modules, libc]
const proof = require('node:crypto').createHash('sha256')
  .update([process.argv[1], ...facts].join('\n')).digest('hex')
process.stdout.write(JSON.stringify([...facts, proof]))
"""

# (ELF machine, class, data encoding) to Node's process.arch.
ELF_ARCH = {
    (3, 1, 1): "ia32", (62, 2, 1): "x64", (40, 1, 1): "arm", (183, 2, 1): "arm64",
    (8, 1, 1): "mipsel", (8, 1, 2): "mips", (21, 2, 1): "ppc64", (21, 2, 2): "ppc64",
    (22, 2, 2): "s390x", (243, 2, 1): "riscv64", (258, 2, 1): "loong64",
}
NODE_VERSION = re.compile(r"(?:0|[1-9]\d{0,4})(?:\.(?:0|[1-9]\d{0,4})){2}"
                          r"(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?", re.ASCII)


class ProbeStream:
    """Keep exact, bounded bytes. Never parse a sanitized diagnostic preview as evidence."""

    def __init__(self):
        self.data = bytearray()
        self.total = 0
        self.eof = False

    def read(self, fd):
        chunk = os.read(fd, MAX_PROBE_OUTPUT + 1)
        self.total += len(chunk)
        self.eof = not chunk
        if self.total <= MAX_PROBE_OUTPUT:
            self.data.extend(chunk)


def runtime_profile(data, challenge, arch, digest):
    code = "VERIFY_RUNTIME_PROBE_FAILED"
    try:
        facts = parse_json(data)
    except (ValueError, RecursionError):
        raise ValueError(code) from None
    require(isinstance(facts, list) and len(facts) == 6 and all(safe_text(item, 128) for item in facts), code)
    platform, observed_arch, version, modules, libc, proof = facts
    require(platform == "linux" and observed_arch == arch and NODE_VERSION.fullmatch(version)
            and re.fullmatch(r"[1-9][0-9]{0,9}", modules) and libc in ("glibc", "musl", "unknown"), code)
    require(proof == hashlib.sha256("\n".join([challenge, *facts[:-1]]).encode()).hexdigest(), code)
    return {"runtimeSha256": digest, "platform": platform, "arch": observed_arch,
            "version": version, "modules": modules, "libc": libc}


def prepare_runtime(request, directory, scope, owner):
    node = directory / "node"
    copy_verified_runtime(request["runtime"], node, request["runtimeSha256"], owner.check)
    with node.open("rb") as binary:
        header = binary.read(20)
    require(len(header) == 20 and header[:4] == b"\x7fELF" and header[4] in (1, 2)
            and header[5] in (1, 2) and header[6] == 1
            and int.from_bytes(header[16:18], "little" if header[5] == 1 else "big") in (2, 3),
            "VERIFY_RUNTIME_FORMAT")
    machine = int.from_bytes(header[18:20], "little" if header[5] == 1 else "big")
    arch = ELF_ARCH.get((machine, header[4], header[5]))
    require(arch is not None, "VERIFY_RUNTIME_FORMAT")
    node.chmod(0o500)
    challenge = os.urandom(32).hex()
    args = sandbox(node) + ["--remount-ro", "/", "--chdir", "/", "--",
                            "/tools/node", "--eval", NODE_PROBE, challenge]
    streams = {name: ProbeStream() for name in ("stdout", "stderr")}
    reason, exit_code = run(scope, owner, request["runId"], args, streams, runtime_profile=None)
    owner.check()
    require(reason == "natural-exit" and exit_code == 0 and not streams["stderr"].total
            and streams["stdout"].total <= MAX_PROBE_OUTPUT, "VERIFY_RUNTIME_PROBE_FAILED")
    profile = runtime_profile(streams["stdout"].data, challenge, arch, request["runtimeSha256"])
    if "allowedLibc" in request and profile["libc"] != "unknown":
        require(profile["libc"] in request["allowedLibc"], "VERIFY_RUNTIME_LIBC_MISMATCH")
    return node, profile


def stage_script(request, directory, owner, node):
    workspace = Workspace(directory / "workspace", owner.check)
    workspace.root.mkdir()
    workspace.stage_archive(request["source"], dependencies=False)
    entry = path_parts(request["entry"])
    require(entry in workspace.source and workspace.kinds.get(entry) == FILE, "VERIFY_SCRIPT_ENTRY_INVALID")
    return sandbox(node) + [
        "--size", str(SCRIPT_LIMITS["tmpBytes"]), "--tmpfs", "/tmp",
        "--ro-bind", str(workspace.root), "/workspace", "--remount-ro", "/", "--chdir", "/workspace",
        "--setenv", "HOME", "/tmp", "--setenv", "TMPDIR", "/tmp", "--setenv", "PATH", "/tools",
        "--setenv", "TZ", "UTC", "--setenv", "NO_COLOR", "1",
        "--", "/tools/node", "--max-old-space-size=" + str(SCRIPT_LIMITS["heapMiB"]),
        "--", "/workspace/" + request["entry"],
    ]


def stage(request, directory, owner, node):
    workspace = Workspace(directory / "workspace", owner.check)
    workspace.root.mkdir()
    workspace.stage_archive(request["source"], dependencies=False)
    workspace.stage_archive(request["dependencies"], dependencies=True)
    workspace.finish_links()
    entry = workspace.verified_bin(request)
    report = directory / "report.json"
    report.touch(mode=0o600, exist_ok=False)
    # Older Vite releases look up localhost during startup.
    # Supply loopback names from scratch in the isolated network namespace.
    hosts = directory / "hosts"
    hosts.write_text("127.0.0.1 localhost ih-neo-vitest\n::1 localhost\n", encoding="ascii")
    return command(request, workspace.root, node, entry, report, hosts), report


def read_packet():
    # Keep the byte following the newline on the owner pipe even if it arrives
    # together with the request. The host normally waits for the ready event.
    header = bytearray()
    while len(header) < MAX_HEADER:
        chunk = os.read(0, 1)
        if chunk == b"\n":
            return parse_json(header)
        if not chunk:
            break
        header.extend(chunk)
    raise ValueError("VERIFY_PACKET_INCOMPLETE")


def main(*, shell=None):
    run_id = None
    try:
        request = read_packet()
        if isinstance(request, dict) and safe_text(request.get("runId"), 64) and HEX.fullmatch(request["runId"]):
            run_id = request["runId"]
        if shell:
            shell.validate(request)
        else:
            validate_request(request)
        scope = Scope(run_id)
        probe_only = request["recipe"] == PROBE
        script = shell is not None or request["recipe"] == SCRIPT
        streams = {name: ScriptStream() if script else Stream() for name in ("stdout", "stderr")}
        started = time.monotonic()
        exit_code, summary, failures, report_status = None, None, [], "not-collected"
        with selectors.DefaultSelector() as watch:
            owner = Owner(request.get("timeoutMs"), watch)
            for signum in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
                signal.signal(signum, owner.on_signal)
            send("ready", run_id)
            try:
                with tempfile.TemporaryDirectory(prefix="ih-neo-vitest-", dir="/tmp") as temp:
                    directory = Path(temp)
                    try:
                        node, profile = prepare_runtime(request, directory, scope, owner)
                        if shell:
                            args = shell.stage(request, directory, node, scope, owner)
                        elif script:
                            args = stage_script(request, directory, owner, node)
                        elif not probe_only:
                            args, report = stage(request, directory, owner, node)
                    except (ValueError, OSError):
                        owner.check()
                        raise
                    if probe_only:
                        reason = "natural-exit"
                    else:
                        reason, exit_code = run(scope, owner, run_id, args, streams,
                                                runtime_profile=profile, script=script, shell=shell)
                        if not script and reason == "natural-exit":
                            summary, failures, report_status = collect_report(
                                report, request["vitestVersion"], exit_code, owner.check)
            except InterruptedRun as interrupted:
                reason = str(interrupted)
            if owner.poll() and (reason == "natural-exit" or exit_code is None):
                reason = owner.reason
                summary, failures, report_status = None, [], "not-collected"
        require(not scope.peers(), "VERIFY_DRAIN_UNCONFIRMED")
        if probe_only:
            require(reason == "natural-exit", "VERIFY_RUNTIME_PROBE_STOPPED")
            send("receipt", run_id, recipe=PROBE, runtimeSha256=request["runtimeSha256"],
                 treeDrained=True, runtimeProfile=profile)
            return 0
        if reason == "stopped" and exit_code is None:
            reason = "stopped-before-start"
        keys = shell.fields if shell else SCRIPT_FIELDS if script else FIELDS
        fields = {key: request[key] for key in keys}
        if "allowedLibc" in request:
            fields["allowedLibc"] = request["allowedLibc"]
        if exit_code is not None:
            fields["runtimeProfile"] = profile
            if shell:
                fields.update(shell.evidence)
        if script:
            send("receipt", run_id, **fields, sourceSha256=request["source"]["sha256"],
                 treeDrained=True, reason=reason, elapsedMs=round((time.monotonic() - started) * 1000),
                 exitCode=exit_code, streams=None if exit_code is None else
                 {name: stream.observation() for name, stream in streams.items()})
            return 0
        include_tail = summary is None or not summary["success"]
        stdout = streams["stdout"].preview(include_tail=include_tail)
        stderr = streams["stderr"].preview(include_tail=include_tail)
        send("receipt", run_id, **fields, sourceSha256=request["source"]["sha256"],
             dependencySha256=request["dependencies"]["sha256"], treeDrained=True, reason=reason,
             elapsedMs=round((time.monotonic() - started) * 1000), exitCode=exit_code,
             streams={name: stream.observation() for name, stream in streams.items()},
             summary=summary, failures=failures, reportStatus=report_status,
             outputPreview=[stdout] if stdout else [], stderrPreview=stderr)
        return 0
    except BrokenPipeError:
        return 1
    except (Exception, KeyboardInterrupt) as exc:
        detail = str(exc)
        if isinstance(exc, FileNotFoundError) and exc.filename == BWRAP:
            code = "VERIFY_BUBBLEWRAP_UNAVAILABLE"
        else:
            code = detail if re.fullmatch(r"VERIFY_[A-Z_]{1,56}", detail) else "VERIFY_GUEST_FAILED"
        try:
            send("error", run_id, code=code)
        except BrokenPipeError:
            pass
        return 1


if __name__ == "__main__":
    sys.exit(main())
