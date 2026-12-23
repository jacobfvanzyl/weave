"""One request per restricted child. No service, login or journal handles."""
import fnmatch
import hashlib
import json
import os
import secrets
import stat
import sys
import unicodedata
from contextlib import contextmanager

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
from sandbox import restrict

LIMIT = 32768
FILE = 4 << 20
DIR = os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY
changed = "Working tree changed. Inspect the current files before proposing another action."


def check(value, message="Unavailable path or input"):
    if not value:
        raise ValueError(message)


def hidden(name):
    key = unicodedata.normalize("NFD", name).casefold()
    return (key in policy["names"] or key.startswith(tuple(policy["prefixes"])) or
            key.endswith(tuple(policy["suffixes"])) or key in policy["directories"] or
            any(ord(c) < 32 for c in key) or "\\" in key)


def parts(path):
    if path in ("", "."):
        return []
    names = path.split("/")
    check(all(k not in ("", ".", "..") and not hidden(k) for k in names))
    return names


@contextmanager
def directory(names):
    fd = os.open(".", DIR)
    try:
        for name in names:
            child = os.open(name, DIR, dir_fd=fd)
            os.close(fd)
            fd = child
        yield fd
    finally:
        os.close(fd)


def status(fd, name):
    try:
        return os.stat(name, dir_fd=fd, follow_symlinks=False)
    except FileNotFoundError:
        return None


def metadata(info):
    return (info.st_dev, info.st_ino, info.st_mode, info.st_nlink,
            info.st_size, info.st_mtime_ns, info.st_ctime_ns)


def revision():
    # Pin the actual checkout, including ignored inputs and Git state, without
    # following links, consulting Git config or reading any file contents.
    digest = hashlib.sha256()
    def visit(fd):
        for name in sorted(os.listdir(fd)):
            info = os.stat(name, dir_fd=fd, follow_symlinks=False)
            digest.update(os.fsencode(name) + b"\0")
            digest.update(str(metadata(info)).encode())
            if stat.S_ISDIR(info.st_mode):
                child = os.open(name, DIR, dir_fd=fd)
                try:
                    visit(child)
                finally:
                    os.close(child)
        digest.update(b"\0")
    with directory([]) as fd:
        visit(fd)
    return digest.hexdigest()


def read(fd, name, start=0, limit=FILE):
    info = status(fd, name)
    check(info and stat.S_ISREG(info.st_mode) and info.st_nlink == 1, "Expected a regular file without links")
    with os.fdopen(os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd), "rb") as f:
        check(metadata(os.fstat(f.fileno())) == metadata(info), changed)
        f.seek(start)
        data = f.read(limit)
    check(b"\0" not in data, "Expected UTF-8 text")
    return data, info


def paths(path):
    names = parts(path)
    if names:
        with directory(names[:-1]) as fd:
            info = status(fd, names[-1])
            if info and stat.S_ISREG(info.st_mode) and info.st_nlink == 1:
                yield fd, names[-1], "/".join(names)
                return
    with directory(names) as root:
        for base, dirs, files, fd in os.fwalk(".", dir_fd=root):
            dirs[:] = sorted(k for k in dirs if not hidden(k))
            for k in sorted(files):
                info = status(fd, k)
                if info and stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and not hidden(k):
                    yield fd, k, "/".join(names + [base[2:], k] if base != "." else names + [k])


def find(path, args):
    query = args.get("query")
    pattern = args.get("pattern")
    check((query or pattern) and len(query or pattern) <= 1024)
    result, size, remaining = [], 0, 64 << 20
    for fd, k, candidate in paths(path):
        if size >= LIMIT or len(result) >= 500 or remaining <= 0:
            result.append("[truncated — narrow the search]")
            break
        if pattern:
            if fnmatch.fnmatchcase(candidate, pattern) or (pattern.startswith("**/") and
                                                         fnmatch.fnmatchcase(candidate, pattern[3:])):
                result.append(candidate)
                size += len(candidate)
            continue
        try:
            data, _ = read(fd, k)
            remaining -= len(data)
            for number, line in enumerate(data.decode().splitlines(), 1):
                index = line.find(query)
                if index >= 0:
                    hit = f"{candidate}:{number}: " + line[max(0, index - 240):index + 600]
                    result.append(hit)
                    size += len(hit)
                    if size >= LIMIT or len(result) >= 500:
                        break
        except (OSError, ValueError):
            continue
    return "\n".join(result) or "No matches"


def edit(fd, name, args):
    before = status(fd, name)
    data = b""
    if before:
        data, before = read(fd, name)
        check(len(data) == before.st_size, "File too large to replace")
    text = args["text"]
    if "oldText" in args:
        old = args["oldText"]
        original = data.decode()
        check(old and original.find(old) >= 0 and original.find(old) == original.rfind(old), "Expected one exact match. Read the file again.")
        text = original.replace(old, text, 1)
    encoded = text.encode()
    check(len(encoded) <= FILE and b"\0" not in encoded)
    tmp = ".agent-" + secrets.token_hex(16)
    handle = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=fd)
    try:
        with os.fdopen(handle, "wb") as f:
            if before:
                os.fchmod(f.fileno(), before.st_mode & 0o777)
            f.write(encoded)
            f.flush()
            os.fsync(f.fileno())
        if before:
            current = status(fd, name)
            check(current and metadata(current) == metadata(before), changed)
            os.replace(tmp, name, src_dir_fd=fd, dst_dir_fd=fd)
        else:
            os.link(tmp, name, src_dir_fd=fd, dst_dir_fd=fd, follow_symlinks=False)
        global published
        published = True
    finally:
        try:
            os.unlink(tmp, dir_fd=fd)
        except FileNotFoundError:
            pass
    os.fsync(fd)
    result = {"state": "succeeded", "text": f"Wrote {len(encoded)} bytes"}
    if len(data) + len(encoded) <= 65536:
        result["edit"] = {"path": args["path"], "before": data.decode(), "after": text}
    return result


def files(tool, args):
    path = args.get("path", ".")
    names = parts(path)
    if tool == "weave_list":
        with directory(names) as fd:
            entries = sorted(k for k in os.listdir(fd) if not hidden(k))
            return "\n".join(entries[:500] + (["[truncated]"] if len(entries) > 500 else []))
    if tool in ("weave_glob", "weave_search"):
        return find(path, args)
    check(names)
    with directory(names[:-1]) as fd:
        name = names[-1]
        if tool == "weave_stat":
            info = status(fd, name)
            check(info and not stat.S_ISLNK(info.st_mode))
            return f"{stat.filemode(info.st_mode)} {info.st_size} bytes"
        if tool == "weave_read":
            start = args.get("offset", 0)
            data, info = read(fd, name, start, min(LIMIT, args.get("length", LIMIT)))
            end = start + len(data)
            suffix = f"\n[continue at byte {end} of {info.st_size}]" if end < info.st_size else ""
            return data.decode(errors="replace") + suffix
        if tool in ("weave_patch", "weave_edit"):
            return edit(fd, name, args)
    raise ValueError("Unknown file operation")


def run(req):
    global policy
    policy = req["policy"]
    info = os.stat(".")
    check(os.getcwd() == req["root"] and f"{info.st_dev}:{info.st_ino}" == req["identity"], changed)
    check(stat.S_ISDIR(os.lstat(".git").st_mode), "Expected the approved Git repository")
    restrict()
    if req["tool"] == "pin":
        return {"revisionId": revision()}
    if req["tool"] == "context":
        return context(req["focus"])
    check(revision() == req["revisionId"], changed)
    if req["tool"] == "weave_shell":
        # Exec in the checked directory with the same Landlock and seccomp
        # domain. Close stdin so a command cannot consume owner input.
        os.dup2(os.open("/dev/null", os.O_RDONLY), 0)
        os.execv("/bin/bash", ["bash", "--noprofile", "--norc", "-c", req["args"]["command"]])
    text = files(req["tool"], req["args"])
    if isinstance(text, dict):
        return text
    return {"state": "succeeded", "text": text[:LIMIT + 128]}


def context(focus):
    # Only approved project paths, from the root through the chosen folder.
    names = parts(focus)
    guides = []
    skills = []
    left = 48000
    for i in range(len(names) + 1):
        folder = names[:i]
        with directory(folder) as fd:
            for file in ("AGENTS.override.md", "AGENTS.md", "CLAUDE.md"):
                if status(fd, file) is not None:
                    path = "/".join(folder + [file])
                    raw, info = read(fd, file, limit=min(24000, left))
                    left -= len(raw)
                    guides.append({"path": path, "text": raw.decode(errors="replace"),
                                   "truncated": len(raw) != info.st_size})
                    break
        for source in (".agents", ".pi"):
            root = "/".join(folder + [source, "skills"])
            try:
                for fd, file, path in paths(root):
                    if file != "SKILL.md" or len(skills) >= 64:
                        continue
                    data, _ = read(fd, file, limit=4096)
                    fields = {}
                    for line in data.decode(errors="replace").splitlines()[1:]:
                        if line.strip() == "---":
                            break
                        key, _, value = line.partition(":")
                        fields[key.strip()] = value.strip().strip("\"'")
                    if fields.get("disable-model-invocation", "").lower() != "true":
                        skills.append({"path": path, "name": fields.get("name", path.split("/")[-2])[:96],
                                       "description": fields.get("description", "")[:300]})
            except (OSError, ValueError):
                pass
    return {"guides": guides, "skills": skills}


if __name__ == "__main__":
    published = False
    request = {}
    try:
        request = json.load(sys.stdin)
        response = run(request)
    except (ValueError, OSError, KeyError, RuntimeError) as e:
        message = str(e) if type(e) in (RuntimeError, ValueError) else "Project path or operation unavailable"
        if request.get("tool") == "weave_shell":
            print(message, file=sys.stderr)
            sys.exit(126)
        response = {"state": "unknown" if published else "failed", "text": message}
    print(json.dumps(response, ensure_ascii=True))
