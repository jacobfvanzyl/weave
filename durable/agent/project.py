"""One request per restricted child. No service, login or journal handles."""
import codecs
import fnmatch
import hashlib
import json
import os
import secrets
import stat
import time
import sys
import unicodedata
from contextlib import contextmanager

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
from sandbox import restrict

LIMIT = 32768
# Only the private helper emits progress. Shell output never extends a deadline.
last_progress = 0

def progress():
    global last_progress
    now = time.monotonic()
    if request.get("tool") != "weave_shell" and now - last_progress > 1:
        print(".", file=sys.stderr, flush=True)
        last_progress = now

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
            progress()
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


def read(fd, name, start=0, limit=-1):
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


def page(rows, args, field="offset"):
    offset = args.get("offset", 0)
    result, size = [], 0
    for i, line in enumerate(rows):
        progress()
        if i < offset:
            continue
        if result and size + len(line) > LIMIT:
            result.append(f"[continue with {field} {i}]")
            break
        result.append(line)
        size += len(line) + 1
    return "\n".join(result)


def find(path, args):
    query = args.get("query")
    pattern = args.get("pattern")
    check(query or pattern)
    for fd, k, candidate in paths(path):
        progress()
        if pattern:
            if fnmatch.fnmatchcase(candidate, pattern) or (pattern.startswith("**/") and
                                                         fnmatch.fnmatchcase(candidate, pattern[3:])):
                yield candidate
            continue
        try:
            with os.fdopen(os.open(k, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd), "rb") as f:
                info = os.fstat(f.fileno())
                check(stat.S_ISREG(info.st_mode) and info.st_nlink == 1)
                # Verify text before returning even a matching prefix.
                decoder = codecs.getincrementaldecoder("utf-8")()
                while chunk := f.read(1 << 20):
                    progress()
                    check(b"\0" not in chunk)
                    decoder.decode(chunk)
                decoder.decode(b"", final=True)
                f.seek(0)
                for number, raw in enumerate(f, 1):
                    progress()
                    check(b"\0" not in raw)
                    line = raw.decode().rstrip("\r\n")
                    index = line.find(query)
                    if index >= 0:
                        yield f"{candidate}:{number}: " + line[max(0, index - 240):index + 600]
        except (OSError, ValueError):
            continue


def edit(fd, name, args):
    before = status(fd, name)
    data = b""
    original = ""
    if before:
        data, before = read(fd, name)
        check(len(data) == before.st_size, changed)
        original = data.decode()
    text = args["text"]
    if "oldText" in args:
        old = args["oldText"]
        check(old and original.find(old) >= 0 and original.find(old) == original.rfind(old), "Expected one exact match. Read the file again.")
        text = original.replace(old, text, 1)
    encoded = text.encode()
    check(b"\0" not in encoded)
    # Save both versions before publishing a large edit. Only the completed
    # receipt exposes these pages to the owner. Never mix them into model text.
    large = len(data) + len(encoded) > 65536
    if large:
        # Align the unchanged tail after a patch, avoiding a false difference
        # on every subsequent page after an insertion or deletion.
        start = original.find(old) if "oldText" in args else 0
        suffix = len(original) - start - len(old) if "oldText" in args else 0
        longest = max(len(original), len(text)) - suffix
        suffix -= min(suffix, LIMIT - longest % LIMIT)
        left, right = len(original) - suffix, len(text) - suffix
        for i in range(0, max(left, right), LIMIT):
            print(json.dumps({"before": original[i:min(i+LIMIT, left)],
                              "after": text[i:min(i+LIMIT, right)]}), flush=True)
        for i in range(left, len(original), LIMIT):
            part = original[i:i+LIMIT]
            print(json.dumps({"before": part, "after": part}), flush=True)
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
    if large:
        result["pagedEdit"] = args["path"]
        result["firstChange"] = start // LIMIT
    else:
        result["edit"] = {"path": args["path"], "before": data.decode(), "after": text}
    return result


def files(tool, args):
    path = args.get("path", ".")
    names = parts(path)
    if tool == "weave_read" and "skillsOffset" in args:
        skills = context(request["focus"], True)["skills"]
        rows = (json.dumps(skill, ensure_ascii=False) for skill in skills)
        return page(rows, {"offset": args["skillsOffset"]}, "skillsOffset") or "No more skills"
    if tool == "weave_list":
        with directory(names) as fd:
            entries = sorted(k for k in os.listdir(fd) if not hidden(k))
            return page(entries, args)
    if tool in ("weave_glob", "weave_search"):
        return page(find(path, args), args) or "No matches"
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
            # Never split a valid UTF-8 character across continuation pages.
            if start + len(data) < info.st_size:
                decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
                decoder.decode(data)
                remainder = decoder.getstate()[0]
                if remainder and len(remainder) < len(data):
                    data = data[:-len(remainder)]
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
        command = req["args"]["command"]
        # Linux bounds a single exec argument even when the total fits.
        if len(command.encode()) >= 32 * os.sysconf("SC_PAGESIZE"):
            script = os.path.join(os.environ["TMPDIR"], "command")
            with open(script, "x", encoding="utf-8") as f:
                f.write(command)
            os.execv("/bin/bash", ["bash", "--noprofile", "--norc", script])
        os.execv("/bin/bash", ["bash", "--noprofile", "--norc", "-c", command])
    text = files(req["tool"], req["args"])
    if isinstance(text, dict):
        return text
    return {"state": "succeeded", "text": text}


def context(focus, all_skills=False):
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
                    raw, info = read(fd, file, limit=left)
                    left -= len(raw)
                    guides.append({"path": path, "text": raw.decode(errors="replace"),
                                   "truncated": len(raw) != info.st_size})
                    break
        for source in (".agents", ".pi"):
            root = "/".join(folder + [source, "skills"])
            try:
                for fd, file, path in paths(root):
                    if file != "SKILL.md":
                        continue
                    data, _ = read(fd, file)
                    fields = {}
                    for line in data.decode(errors="replace").splitlines()[1:]:
                        if line.strip() == "---":
                            break
                        key, _, value = line.partition(":")
                        fields[key.strip()] = value.strip().strip("\"'")
                    if fields.get("disable-model-invocation", "").lower() != "true":
                        skills.append({"path": path, "name": fields.get("name", path.split("/")[-2]),
                                       "description": fields.get("description", "")})
            except (OSError, ValueError):
                pass
    if all_skills:
        return {"skills": skills}
    size = 0
    for index, skill in enumerate(skills):
        size += len(json.dumps(skill))
        if size > LIMIT:
            return {"guides": guides, "skills": skills[:index], "moreSkills": True}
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
