"""Unprivileged, one-session receiver for Weave's private replica protocol.

The provider starts this source over a fresh stdin pipe after stopping all
prior users. No worker token, provider token, service URL or storage API.
Treat all disk state, including the acceleration index, as untrusted.
"""
from collections import deque
from concurrent.futures import ThreadPoolExecutor, wait
import contextlib
import hashlib
import json
import os
import re
import stat
import struct
import sys
import time
import unicodedata

BLOCK = 4 << 20
MAX_FILE = 256 << 20
MAX_FILES = 131072
MAX_ENTRIES = 262144
MAX_TREE = 32 << 30
DIR = os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY
READ = os.O_NOFOLLOW | os.O_NONBLOCK | os.O_RDONLY
NEW = os.O_NOFOLLOW | os.O_EXCL | os.O_CREAT | os.O_WRONLY
EMPTY = b""
last_progress = time.monotonic()


def progress():
    # An empty frame is progress only, never a reply or a content receipt.
    # Large cold scans can outlast the transport inactivity timer.
    global last_progress
    now = time.monotonic()
    if now - last_progress > 10:
        sys.stdout.buffer.write(bytes(8))
        sys.stdout.buffer.flush()
        last_progress = now


def require(value):
    if not value:
        raise ValueError("invalid replica")


def encode(value):
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False).encode()


def lines(index):
    for path in sorted(index):
        yield encode([path, *index[path]]) + b"\n"


def digest(index):
    h = hashlib.sha256()
    for line in lines(index):
        h.update(line)
    return h.hexdigest()


def snapshot_root(index):
    # PandoFS PFS1 directory IDs. The Tree sends this independent proof
    # with a delta. Check the whole proposed selection before touching disk.
    # The existing flat digest still binds interrupted installs and capture.
    tree = {}
    for path, value in index.items():
        parts = path.split("/")
        node = tree
        for name in parts[:-1]:
            node = node.setdefault(name, {})
            require(isinstance(node, dict))
        require(parts[-1] not in node)
        node[parts[-1]] = value

    def directory(entries):
        h = hashlib.sha256(b"PFS1\x02" + struct.pack(">I", len(entries)))
        for name in sorted(entries):
            data = name.encode()
            h.update(struct.pack(">H", len(data)) + data)
            value = entries[name]
            if isinstance(value, dict):
                h.update(b"\x03" + directory(value))
            else:
                key, size, executable = value
                h.update(struct.pack(">B32sQ", 2 if executable else 1, bytes.fromhex(key), size))
        return h.digest()

    return directory(tree).hex()


def component(name, rules, directory):
    require(name not in ("", ".", "..") and len(name.encode()) <= 255)
    require(not re.search(r"[/\\\x00-\x1f\x7f-\x9f]", name) and not re.match(r"^[a-zA-Z]:", name))
    key = unicodedata.normalize("NFD", name).casefold()
    return not (
        key in rules["names"]
        or key.startswith(tuple(rules["prefixes"]))
        or key.endswith(tuple(rules["suffixes"]))
        or directory and key in rules["directories"]
    )


def valid(path, rules):
    parts = path.split("/")
    require(len(path.encode()) <= 512 and len(parts) <= 64)
    for i, name in enumerate(parts):
        require(component(name, rules, i < len(parts) - 1))


def signature(info):
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size <= MAX_FILE)
    return (info.st_dev, info.st_ino, info.st_mode, info.st_ctime_ns, info.st_mtime_ns, info.st_size)


@contextlib.contextmanager
def parent(root, path, create=False):
    parts = path.split("/")
    folder = os.dup(root)
    try:
        for name in parts[:-1]:
            if create:
                try:
                    os.mkdir(name, 0o700, dir_fd=folder)
                except FileExistsError:
                    pass
            new = os.open(name, DIR, dir_fd=folder)
            os.close(folder)
            folder = new
        yield folder, parts[-1]
    finally:
        os.close(folder)


def stamp(folder, name):
    return os.stat(name, dir_fd=folder, follow_symlinks=False)


def read_hash(folder, name, info):
    expected = signature(info)
    h = hashlib.sha256()
    count = 0
    fd = os.open(name, READ, dir_fd=folder)
    try:
        require(signature(os.fstat(fd)) == expected)
        while True:
            data = os.read(fd, min(256 << 10, info.st_size - count + 1))
            if not data:
                break
            count += len(data)
            require(count <= info.st_size)
            h.update(data)
        require(count == info.st_size and signature(os.fstat(fd)) == expected)
    finally:
        os.close(fd)
    require(signature(stamp(folder, name)) == expected)
    return h.hexdigest()


def scan(root, rules):
    found, folders, omitted = {}, [], set()
    size = 0
    slow = 0

    def visit(folder, prefix):
        nonlocal size, slow
        before = os.fstat(folder).st_mtime_ns
        # Cold storage is latency-bound. Limit outstanding opens and
        # drain every reader before closing or reusing a directory fd.
        pending = deque()

        def finish():
            path, info, result = pending.popleft()
            found[path] = (result.result(), info.st_size, bool(info.st_mode & 0o111))

        try:
            with os.scandir(folder) as children:
                for item in children:
                    progress()
                    name = item.name
                    path = prefix + name
                    info = stamp(folder, name)
                    directory = stat.S_ISDIR(info.st_mode)
                    if not component(name, rules, directory):
                        omitted.add(path)
                        continue
                    require(len(path.encode()) <= 512 and path.count("/") < 64)
                    require(len(found) + len(folders) < MAX_ENTRIES)
                    if directory:
                        child = os.open(name, DIR, dir_fd=folder)
                        try:
                            visit(child, path + "/")
                        finally:
                            os.close(child)
                        folders.append(path)
                        require(len(found) + len(folders) <= MAX_ENTRIES)
                    else:
                        size += info.st_size
                        require(size <= MAX_TREE and len(found) < MAX_FILES)
                        # A future per small resident file costs more than
                        # reading it here. Switch to concurrent IO on three
                        # consecutive slow reads. This only affects scheduling.
                        if slow < 3 and info.st_size <= 256 << 10:
                            start = time.monotonic()
                            key = read_hash(folder, name, info)
                            slow = slow + 1 if time.monotonic() - start >= 0.001 else 0
                            found[path] = (key, info.st_size, bool(info.st_mode & 0o111))
                            continue
                        found[path] = None
                        pending.append((path, info, readers.submit(read_hash, folder, name, info)))
                        if len(pending) == 16:
                            finish()
            while pending:
                finish()
        finally:
            if pending:
                wait([task for _, _, task in pending])
        require(before == os.fstat(folder).st_mtime_ns)

    # A second scandir on the same open description can miss entries
    # added since the first pass (observed on Btrfs). Open relative to
    # the pinned inode, never the original path. dup shares the cursor.
    with ThreadPoolExecutor(max_workers=8) as readers:
        fresh = os.open(".", DIR, dir_fd=root)
        try:
            visit(fresh, "")
        finally:
            os.close(fresh)
    return found, folders, omitted


def file_range(root, path, expected, offset, length):
    require(0 <= offset <= offset + length <= expected[1] and length <= BLOCK)
    with parent(root, path) as (folder, name):
        with os.fdopen(os.open(name, READ, dir_fd=folder), "rb") as f:
            before = signature(os.fstat(f.fileno()))
            require(before[-1] == expected[1])
            f.seek(offset)
            data = f.read(length)
            require(len(data) == length and signature(os.fstat(f.fileno())) == before)
            if length == expected[1]:
                require(hashlib.sha256(data).hexdigest() == expected[0])
            return data


# Never read through a command-supplied link. Each replacement is a new
# inode, even when two paths refer to the same content in object storage.
@contextlib.contextmanager
def replacement(folder, name, executable):
    temporary = ".weave-" + os.urandom(16).hex()
    fd = os.open(temporary, NEW, 0o600, dir_fd=folder)
    try:
        with os.fdopen(fd, "wb") as f:
            yield f
            os.fchmod(f.fileno(), 0o700 if executable else 0o600)
        os.replace(temporary, name, src_dir_fd=folder, dst_dir_fd=folder)
    finally:
        with contextlib.suppress(FileNotFoundError):
            os.unlink(temporary, dir_fd=folder)


class Replica:
    def __init__(self, config):
        self.name = config["name"]
        require(re.fullmatch(r"weave-work-[0-9a-f-]{36}", self.name))
        self.rules = config["rules"]
        self.install = config["mode"] == "install"
        self.incremental = self.install and config.get("delta") == 1
        require(self.install or config["mode"] == "capture")
        self.sidecar = self.name + ".index"
        self.partial = self.name + ".partial"
        self.download = None
        if self.install:
            with contextlib.suppress(FileExistsError):
                os.mkdir(self.name, 0o700)
        self.root = os.open(self.name, DIR)
        self.current, self.folders, self.omitted = scan(self.root, self.rules)
        self.hash = digest(self.current)
        self.base = {}
        self.writing = None
        self.dirty = False

    def info(self):
        return {"digest": self.hash, "files": len(self.current),
                "bytes": sum(item[1] for item in self.current.values())}

    def load(self, proof):
        # The file is writable by the command. Trust only a complete,
        # canonical index matching the digest retained off this machine.
        try:
            with os.fdopen(os.open(self.sidecar, READ), "rb") as f:
                signature(os.fstat(f.fileno()))
                index = {}
                while True:
                    data = f.readline(2049)
                    if not data:
                        break
                    require(len(data) <= 2048 and len(index) < MAX_FILES)
                    path, key, size, executable = json.loads(data)
                    index[path] = (key, size, executable)
                require(digest(index) == proof)
            self.base = index
            return True
        except (OSError, ValueError, TypeError, RecursionError):
            self.base = {}
            return False

    def manifest(self, entries):
        for entry in entries:
            path = entry["path"]
            valid(path, self.rules)
            require(path not in self.base and len(self.base) < MAX_FILES)
            require(0 <= entry["size"] <= MAX_FILE and isinstance(entry["executable"], bool))
            require(re.fullmatch(r"[a-f0-9]{64}", entry["id"]))
            self.base[path] = (entry["id"], entry["size"], entry["executable"])

    def overlay(self, op):
        require(self.incremental and not self.dirty and not self.base)
        require(op["previous"] == self.hash)
        self.base = self.current.copy()
        for path in op["remove"]:
            del self.base[path]
        for item in op["files"]:
            self.base.pop(item["path"], None)
        self.manifest(op["files"])
        require(snapshot_root(self.base) == op["root"])
        return digest(self.base)

    def prepare(self, proof):
        require(self.install and proof == digest(self.base) and not self.dirty)
        self.dirty = True
        dirs = set()
        for path in self.base:
            segments = path.split("/")
            for i in range(1, len(segments)):
                dirs.add("/".join(segments[:i]))
        require(not (dirs & self.base.keys()))
        # A replacement must never cover a local-only path or its parent.
        for path in self.omitted:
            while path:
                require(path not in self.base)
                path = path.rpartition("/")[0]
        required = sum(size for _, size, _ in self.base.values())
        require(required <= MAX_TREE)
        free = os.fstatvfs(self.root)
        reserved = 0
        with contextlib.suppress(FileNotFoundError):
            reserved = signature(os.lstat(self.partial))[-1]
        require(required - self.info()["bytes"] <= free.f_bavail * free.f_frsize + reserved)

        # Reuse matching files and leave generated dependency directories
        # untouched. A removed directory is only removed if actually empty.
        # Move obsolete regular files directly into empty destinations
        # when an exact content match exists. File/directory swaps are
        # reconciled by the normal replacement pass below.
        moves = {v[:2]: p for p, v in self.current.items() if p not in self.base}
        for path, item in self.base.items():
            old = moves.get(item[:2])
            if not old or path in self.current:
                continue
            progress()
            try:
                with parent(self.root, old) as (a, old_name), parent(self.root, path, True) as (b, name):
                    try:
                        stamp(b, name)
                    except FileNotFoundError:
                        os.rename(old_name, name, src_dir_fd=a, dst_dir_fd=b)
                        self.current[path] = self.current.pop(old)
                        del moves[item[:2]]
            except NotADirectoryError:
                pass
        self.reuse = {}
        self.missing = []
        self.duplicates = []
        for path, item in self.current.items():
            progress()
            wanted = self.base.get(path)
            if not wanted:
                with parent(self.root, path) as (folder, name):
                    os.unlink(name, dir_fd=folder)
            elif item[:2] == wanted[:2]:
                self.reuse[item[0]] = path
                if item[2] != wanted[2]:
                    with parent(self.root, path) as (folder, name):
                        fd = os.open(name, READ, dir_fd=folder)
                        try:
                            signature(os.fstat(fd))
                            os.fchmod(fd, 0o700 if wanted[2] else 0o600)
                        finally:
                            os.close(fd)
        for path in self.folders:
            progress()
            if path not in dirs:
                with parent(self.root, path) as (folder, name):
                    try:
                        os.rmdir(name, dir_fd=folder)
                    except OSError:
                        if path in self.base:
                            raise
        for path, item in self.base.items():
            progress()
            if item[:2] == self.current.get(path, ())[:2]:
                continue
            if item[0] in self.reuse:
                self.duplicates.append(path)
            else:
                self.missing.append(path)
                self.reuse[item[0]] = path
        self.position = 0
        return len(self.missing)

    def needs(self, offset, limit):
        require(self.install and self.position == offset and 0 < limit <= 4096)
        result = []
        budget = 960 << 10
        for path in self.missing[offset:offset + limit]:
            # Worst case JSON quoting of the path plus all fixed fields.
            budget -= 2 * len(path.encode()) + 144
            if budget < 0:
                break
            key, size, executable = self.base[path]
            result.append(dict(path=path, id=key, size=size, executable=executable))
        return result

    def resume(self, path, hashes):
        # An interrupted large file stays outside the project. Verify its
        # prefix against receipts kept by Compute, not local metadata.
        require(self.install and self.download is None and path == self.missing[self.position])
        require(self.base[path][1] > BLOCK and len(hashes) * BLOCK < self.base[path][1])
        if not hashes:
            with contextlib.suppress(FileNotFoundError):
                os.unlink(self.partial)
        flags = os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK
        f = os.fdopen(os.open(self.partial, flags, 0o600), "r+b")
        try:
            signature(os.fstat(f.fileno()))
            h = hashlib.sha256()
            count = 0
            for proof in hashes:
                progress()
                block = f.read(BLOCK)
                if len(block) != BLOCK or hashlib.sha256(block).hexdigest() != proof:
                    break
                h.update(block)
                count += 1
            f.seek(count * BLOCK)
            f.truncate()
            self.download = (f, h)
            return count
        except BaseException:
            f.close()
            raise

    def write(self, path, offset, data):
        require(self.install and path == self.missing[self.position])
        key, size, executable = self.base[path]
        if self.download is not None:
            f, h = self.download
            require(offset == f.tell() and len(data) == min(BLOCK, size - offset))
            f.write(data)
            f.flush()
            h.update(data)
            if f.tell() == size:
                require(h.hexdigest() == key)
                os.fchmod(f.fileno(), 0o700 if executable else 0o600)
                require(signature(os.fstat(f.fileno())) == signature(os.lstat(self.partial)))
                f.close()
                with parent(self.root, path, True) as (folder, name):
                    os.replace(self.partial, name, dst_dir_fd=folder)
                self.download = None
                self.position += 1
            return
        require(size <= BLOCK)
        if self.writing is None:
            require(offset == 0)
            stack = contextlib.ExitStack()
            folder, name = stack.enter_context(parent(self.root, path, True))
            f = stack.enter_context(replacement(folder, name, executable))
            self.writing = (stack, f, hashlib.sha256())
        stack, f, h = self.writing
        require(offset == f.tell() and offset + len(data) <= size)
        h.update(data)
        f.write(data)
        if f.tell() == size:
            require(h.hexdigest() == key)
            stack.close()
            self.writing = None
            self.position += 1

    def seal(self, proof):
        require(self.install and self.writing is None and self.download is None)
        if self.dirty:
            require(self.position == len(self.missing))
            for path in self.duplicates:
                progress()
                key, size, executable = self.base[path]
                source = self.reuse[key]
                with parent(self.root, path, True) as (folder, name):
                    with replacement(folder, name, executable) as f:
                        for offset in range(0, size, BLOCK):
                            f.write(file_range(self.root, source, self.base[source], offset,
                                               min(BLOCK, size-offset)))
            self.current = scan(self.root, self.rules)[0]
            self.hash = digest(self.current)
        require(self.hash == proof)
        with contextlib.suppress(FileNotFoundError):
            os.unlink(self.partial)
        with replacement(None, self.sidecar, False) as f:
            f.writelines(lines(self.current))
        return self.info()

    def differences(self, proof):
        require(not self.install and digest(self.base) == proof)
        # Refer only to an existing file in the approved immutable base.
        self.sources = {self.base[p]: p for p in sorted(self.base)}
        self.changes = [("delete", p) for p in sorted(self.base.keys() - self.current.keys())]
        for path in sorted(self.current):
            old, new = self.base.get(path), self.current[path]
            if old == new:
                continue
            if old and old[:2] == new[:2]:
                kind = "chmod"
            elif new in self.sources:
                kind = "copy"
            else:
                kind = "parts" if new[1] > BLOCK else "put"
            self.changes.append((kind, path))
        return len(self.changes)

    def changes_page(self, offset):
        require(0 <= offset < len(self.changes))
        header, body = [], bytearray()
        # Bound the number of distinct directory manifests as well as the
        # payload. An approved copy may visit a different source subtree.
        parents = {""}
        for kind, path in self.changes[offset:offset + 128]:
            row = dict(kind=kind, path=path)
            paths = [path]
            if kind == "copy":
                paths.append(self.sources[self.current[path]])
            for name in paths:
                while "/" in name:
                    name = name.rsplit("/", 1)[0]
                    if name in parents:
                        break
                    parents.add(name)
            if len(parents) > 256:
                break
            if kind == "copy":
                row.update(source=self.sources[self.current[path]], id=self.current[path][0])
            elif kind != "delete":
                key, size, executable = self.current[path]
                row["executable"] = executable
                if kind != "chmod":
                    row.update(id=key, size=size)
                if kind == "parts" and header:
                    break
                if kind == "put":
                    if len(body) + size > BLOCK:
                        break
                    body.extend(file_range(self.root, path, self.current[path], 0, size))
            header.append(row)
            if kind == "parts":
                break
        return header, body

    def handle(self, op, data):
        kind = op["kind"]
        if kind == "manifest":
            self.manifest(op["files"])
        elif kind == "overlay":
            return self.overlay(op), EMPTY
        elif kind == "prepare":
            return self.prepare(op["digest"]), EMPTY
        elif kind == "needs":
            return self.needs(op["offset"], op.get("limit", 512)), EMPTY
        elif kind == "resume":
            return self.resume(op["path"], op["hashes"]), EMPTY
        elif kind == "write":
            at = 0
            for path, offset, length in op["slices"]:
                self.write(path, offset, data[at:at+length])
                at += length
            require(at == len(data))
        elif kind == "seal":
            return self.seal(op["digest"]), EMPTY
        elif kind == "remember":
            # Cache the intended index only. A new helper must scan again
            # and prove the actual files before authorizing a command.
            require(self.install and self.dirty and self.writing is None and self.download is None)
            with replacement(None, self.sidecar, False) as f:
                f.writelines(lines(self.base))
        elif kind == "load":
            return self.load(op["digest"]), EMPTY
        elif kind == "diff":
            return self.differences(op["digest"]), EMPTY
        elif kind == "changes":
            return self.changes_page(op["offset"])
        elif kind == "part":
            path = op["path"]
            return True, file_range(self.root, path, self.current[path], op["offset"], op["length"])
        elif kind == "snapshot":
            require(self.install and self.writing is None and self.download is None)
            actual = scan(self.root, self.rules)[0]
            return dict(digest=digest(actual), files=len(actual),
                        bytes=sum(item[1] for item in actual.values())), EMPTY
        elif kind == "confirm":
            require(not self.install and digest(scan(self.root, self.rules)[0]) == self.hash)
            return self.info(), EMPTY
        else:
            raise ValueError("unknown replica operation")
        return True, EMPTY


def main():
    os.umask(0o077)
    service = None
    stream = sys.stdin.buffer
    out = sys.stdout.buffer
    while True:
        prefix = stream.read(8)
        if not prefix:
            break
        header, raw = struct.unpack(">II", prefix)
        require(0 < header <= 1 << 20 and raw <= BLOCK)
        request, data = json.loads(stream.read(header)), stream.read(raw)
        require(len(data) == raw)
        if service is None:
            require(request["kind"] == "open")
            service = Replica(request)
            result, body = service.info(), EMPTY
            if service.incremental:
                result["delta"] = 1
        else:
            result, body = service.handle(request, data)
        payload = encode(result)
        require(len(payload) <= 1 << 20 and len(body) <= BLOCK)
        out.write(struct.pack(">II", len(payload), len(body)))
        out.write(payload)
        out.write(body)
        out.flush()
    require(service and service.writing is None and service.download is None)


if __name__ == "__main__":
    main()
