"""Isolated live Mac / Linux rehearsal. Requires authenticated Codex on both."""

import argparse
import contextlib
import json
import os
from pathlib import Path
import re
import shutil
import socket
import subprocess as sp
import tempfile
import time
import uuid

HERE = Path(__file__).resolve().parent
SSH = ["ssh", "-S", "none", "-oBatchMode=yes", "-oConnectTimeout=7", "-oExitOnForwardFailure=yes"]
REX = "https://blob.superlogical.com/download/rex/preview/1e625b63678f34ed0d18abe8de2cce6bd3308c30/rex-linux-amd64.tar.gz"
DIGEST = "7d550c4a61b7c1ab010a5c560fe495afd0b42bb130e402467c04fdb0ebf8ebf3"
FIXTURE = """
mkdir -p garden unrelated/garden rt
touch init.lua
git init -q garden
git -C garden remote add origin https://example.invalid/weave/garden.git
echo "$marker" >garden/marker
"""


def run(*cmd, **kw):
    return sp.check_output(cmd, text=True, timeout=60, **kw).strip()


def eventually(fn, seconds=15):
    end = time.monotonic() + seconds
    while True:
        value = fn()
        if value:
            return value
        if time.monotonic() > end:
            raise TimeoutError(fn)
        time.sleep(0.15)


def stop(p):
    if p.poll() is None:
        if p.stdin:
            p.stdin.close()  # remote shell owns and reaps its foreground service
        else:
            p.terminate()
        try:
            p.wait(timeout=7)
        except sp.TimeoutExpired:
            p.kill()
            p.wait()


class Lab:
    def __init__(self, stack, d, host):
        self.stack = stack
        self.d = Path(d)
        self.host = host
        self.root = str(self.d / "a")
        self.mac = "unix://" + d + "/rex.sock"
        self.peer = "unix://" + d + "/transport"
        self.env = dict(
            HOME=d,
            USER=os.environ["USER"],
            SHELL="/bin/sh",
            TMPDIR=d,
            XDG_CONFIG_HOME=d + "/.config",
            XDG_STATE_HOME=d + "/.state",
            PATH=":".join([str(Path(shutil.which(x)).parent) for x in ["node", "rex"]])
            + ":/usr/bin:/bin:/usr/sbin:/sbin",
        )
        self.log = stack.enter_context(open(self.d / "log", "w"))
        self.remote = self.ssh("mktemp -d /tmp/wve378.XXXXXXXX")
        if not re.fullmatch("/tmp/wve378\\.[A-Za-z0-9]{8}", self.remote):
            raise ValueError("unexpected temporary path")
        stack.callback(self.ssh, "rm -rf -- " + self.remote)

    def ssh(self, script):
        return run(*SSH, self.host, script)

    def start(self, *args, **kwargs):
        p = sp.Popen(args, stdout=self.log, stderr=self.log, cwd=self.d, **kwargs)
        self.stack.callback(stop, p)
        return p

    def service(self, cmd):
        script = (
            "cd "
            + self.remote
            + " || exit 1; "
            + cmd
            + ' </dev/null & p=$!; trap "kill $p 2>/dev/null; wait $p" EXIT; read line'
        )
        return self.start(*SSH, self.host, script, stdin=sp.PIPE)

    def rex(self, server, *args):
        return run(
            "rex", "--autostart=false", "--timeout", "3s", "-S", server, *args, env=self.env, cwd=self.d
        )

    def api(self, server, operation, **kw):
        return json.loads(self.rex(server, "api", "call", operation, json.dumps(kw)))

    def linux(self):
        self.linux_rex = self.service(
            "env -i HOME=$PWD USER=$USER PATH=$PWD:/usr/bin:/bin SHELL=/bin/sh "
            'XDG_RUNTIME_DIR=$PWD/rt ./rex server run --state-dir "$PWD/state" '
            '--listen unix://$PWD/rex.sock --config "$PWD/init.lua"'
        )
        eventually(lambda: self.ssh("test -S " + self.remote + "/rex.sock && echo yes || true"))

    def bridge(self):
        path = self.d / "transport"
        path.unlink(missing_ok=True)
        self.link = self.start(*SSH, "-N", "-L", str(path) + ":" + self.remote + "/rex.sock", self.host)
        eventually(path.is_socket)

    def forward(self):
        self.fwd = self.start(
            "node",
            HERE / "rex.mjs",
            self.root,
            self.mac,
            "lab",
            self.remote + "/a",
            "--reverse-grant",
            env=self.env,
        )
        eventually(self.path.is_socket)
        self.tunnel = next(
            s["session_id"]
            for s in self.api(self.peer, "session.list")["sessions"]
            if s["label"].startswith("weave-")
        )
        blocks = self.api(self.peer, "session.list_blocks", session_id=self.tunnel)["blocks"]
        print("Tunnel", self.tunnel, [(b["flavor"], b.get("placement")) for b in blocks])
        assert len(blocks) == 2 and not self.api(self.peer, "session.view", session_id=self.tunnel).get(
            "windows"
        )
        assert self.path.stat().st_mode & 0o077 == 0

    def catalog(self):
        return json.loads(
            run("node", HERE / "navigator.mjs", self.root, self.mac, "catalog", env=self.env)
        )

    def view(self, *args):
        return json.loads(
            self.rex(
                self.mac,
                "new",
                "Garden",
                "--shell",
                "none",
                "--json",
                "--cwd",
                str(self.d),
                "--",
                "node",
                str(HERE / "navigator.mjs"),
                self.root,
                self.mac,
                *args,
            )
        )

    def setup(self):
        print(run("rex", "version"), run("node", "-v"), run("codex", "--version"))
        print(self.ssh("uname -sm; rex version | head -1; node -v; codex --version"))
        r = self.remote
        run("sh", "-ec", "marker=Mac-fern\n" + FIXTURE, cwd=self.d)
        print(
            self.ssh(f"""set -e
cd {r}
umask 077
marker=Linux-basil
{FIXTURE}
curl -fsSL --max-time 45 {REX} -o rex.tgz
echo '{DIGEST}  rex.tgz' | sha256sum -c -
tar xzf rex.tgz rex
./rex version""")
        )
        sources = [
            "agent.mjs",
            "agent.test.mjs",
            "authority.mjs",
            "codex.mjs",
            "navigator.mjs",
            "rex.mjs",
            "wire.mjs",
        ]
        sp.run(
            ["scp", "-q", "-oBatchMode=yes", *sources, self.host + ":" + r + "/"], cwd=HERE, check=True
        )
        print(self.ssh("cd " + r + " && node --test --test-skip-pattern='pinned AG-UI' agent.test.mjs"))
        self.local = run(
            "node",
            HERE / "agent.mjs",
            "init",
            self.root,
            "Mac",
            "garden",
            "unrelated/garden",
            cwd=self.d,
        )
        self.owner = self.ssh("cd " + r + " && node agent.mjs init a Linux garden unrelated/garden")
        self.start("node", HERE / "agent.mjs", "serve", self.root, "--accept", self.owner)
        self.start(
            "rex",
            "server",
            "run",
            "--extra-listen",
            self.mac,
            "--state-dir",
            str(self.d / "state"),
            "--config",
            str(self.d / "init.lua"),
            env=self.env,
        )
        eventually((self.d / "rex.sock").is_socket)
        self.linux()
        self.bridge()
        self.host_id = self.api(self.peer, "server.status")["host_id"]
        self.record = self.api(
            self.mac, "hosts.put", host=dict(label="lab", host_id=self.host_id, endpoints=[self.peer])
        )["host"]
        self.path = Path(self.root) / self.host_id
        self.forward()
        absent = self.catalog()[1]
        print("Before Agent start", absent)
        assert absent["error"] == "Agent unavailable"
        self.agent = self.service("node agent.mjs serve a --delegate " + self.local)
        self.ready()
        routes = self.catalog()
        assert [r["owner"] for r in routes] == [self.local, self.owner]
        for route in routes:
            print(route["label"], route["rex"], route["owner"], route["capabilities"])
        a, b = routes
        assert a["projects"][0]["group"] == b["projects"][0]["group"]
        assert len({p["group"] for row in routes for p in row["projects"]}) == 3
        self.project = b["projects"][0]
        print("Projects", [(p["group"], p["cwd"]) for row in routes for p in row["projects"]])
        print("Local Rex", self.mac, "Agent", self.root)

    def ready(self):
        def probe():
            try:
                return self.call("catalog")["owner"] == self.owner
            except (OSError, EOFError):
                return False

        eventually(probe, 30)

    @contextlib.contextmanager
    def stream(self, op, local=False, **args):
        with socket.socket(socket.AF_UNIX) as sock:
            sock.settimeout(8)
            sock.connect(self.root + "/owner" if local else str(self.path))
            data = dict(op=op, owner=self.local if local else self.owner, **args)
            sock.sendall(json.dumps(data).encode() + b"\n")
            with sock.makefile("rb") as source:

                def receive():
                    while line := source.readline():
                        frame = json.loads(line)
                        if "ping" not in frame:
                            return frame
                    raise EOFError

                yield receive

    def call(self, *args, **kw):
        with self.stream(*args, **kw) as read:
            return read()

    def wait(self, ref, status, local=False, require_drafts=False):
        with self.stream("watch", ref=ref, local=local) as read:
            end = time.monotonic() + 100
            drafts = 0
            while time.monotonic() < end:
                frame = read()
                drafts += bool(event(frame, "STATE_SNAPSHOT")["snapshot"]["weave"].get("partial"))
                if frame["status"] == status:
                    print(ref[-8:], status, "cursor", frame["cursor"], "drafts", drafts)
                    assert drafts or not require_drafts
                    return frame
                assert frame["status"] not in ("failed", "unknown", "interrupted", "completed"), frame
            raise TimeoutError(status)


def event(frame, kind):
    return next(e for e in frame["events"] if e["type"] == kind)


def messages(frame):
    return event(frame, "MESSAGES_SNAPSHOT")["messages"]


def approval(frame):
    return event(frame, "RUN_FINISHED")["outcome"]["interrupts"][0]


def key():
    return str(uuid.uuid4())


def exercise(lab):
    # Operator automation uses typed Agent requests over the Rex forward.
    # Captures are solely visual evidence, never an input or a decision source.
    events = lab.start("rex", "-S", lab.mac, "--autostart=false", "events", "--json", env=lab.env)
    time.sleep(0.3)
    v = lab.view()
    time.sleep(0.6)
    print(lab.rex(lab.mac, "capture", "-s", "Garden", "--trim")[:1200])
    block = v["initial_windows"][0]["block_ids"][0]
    desc = lab.api(lab.mac, "session.describe_block", session_id=v["session_id"], block_id=block)
    print("Native methods", list(desc["api"]["methods"])[:12])
    detached = lab.api(
        lab.mac,
        "session.new_block",
        session_id=v["session_id"],
        flavor="com.superlogical.terminal.shell",
        label="Detached navigator",
        options=dict(shell="none", command=["node", str(HERE / "navigator.mjs"), lab.root, lab.mac]),
    )
    time.sleep(0.6)
    meta = lab.api(
        lab.mac,
        "block.method",
        session_id=v["session_id"],
        block_id=detached["block_id"],
        method="process",
        args={},
    )
    print("Detached navigator process", str(meta)[:300])
    lab.rex(lab.mac, "kill", v["session_id"])
    stop(events)
    print(
        "Rex events",
        [line[:95] for line in (lab.d / "log").read_text().splitlines() if line.startswith("{")][:4],
    )
    prompt = "Call read_marker once. Then report the marker in a single sentence."
    v = lab.view("new", lab.project["id"], prompt)
    ref = eventually(lambda: next((t["ref"] for t in lab.call("catalog")["threads"]), None))
    pending = lab.wait(ref, "waiting")
    a = approval(pending)
    print("Decision", a["message"], a["id"])
    assert a["message"].endswith(lab.project["cwd"] + "/marker (up to 128 bytes) and return it to Codex")
    provider = pending["provider"]
    assert provider["cwd"] == lab.project["cwd"]
    pid = int(provider["pid"])
    process = lab.ssh(f"ps -p {pid} -o comm=; readlink /proc/{pid}/cwd")
    print("Linux provider", provider, process)
    assert "codex" in process and process.endswith(lab.project["cwd"])
    print(lab.rex(lab.mac, "capture", "-s", "Garden", "--trim")[-950:])

    def second():
        return json.loads(lab.ssh(f"cd {lab.remote} && node navigator.mjs a - read {ref}"))

    b = second()
    assert messages(b) == messages(pending) and approval(b) == a
    print("Independent Linux client recovered pending and history")
    answer = dict(ref=ref, turn=pending["turn"], request=a["id"], approved=True)
    # Rex launches an independent decision client, with the exact pending request.
    # The actor is the owner. No terminal input or access to provider internals.
    answer_key = key()
    lab.api(
        lab.mac,
        "session.new_block",
        session_id=v["session_id"],
        flavor="com.superlogical.terminal.shell",
        label="Decide fixture read",
        options=dict(
            shell="none",
            command=[
                "node",
                str(HERE / "navigator.mjs"),
                lab.root,
                lab.mac,
                "decide",
                ref,
                pending["turn"],
                a["id"],
                "yes",
                answer_key,
            ],
        ),
    )

    def received():
        row = lab.call("receipt", key=answer_key)
        return row if not row.get("unknown") else None

    receipt = eventually(received)
    assert receipt["status"] == "running"
    stale = lab.call("answer", key=key(), **answer)
    assert "stale" in stale["error"]
    print("Answer", receipt, "competing answer", stale)
    lab.rex(lab.mac, "kill", v["session_id"])
    assert not lab.api(lab.mac, "session.list").get("sessions")
    assert lab.call("watch", ref=ref)["status"] == "running"
    print("Zero visible sessions while running")
    v = lab.view("open", ref)
    done = lab.wait(ref, "completed", require_drafts=True)
    assert done["provider"] == provider and messages(done) == messages(second())
    assert [m["content"] for m in messages(done) if m["role"] == "tool"] == ["Linux-basil"]
    assert sum(m["role"] == "user" for m in messages(done)) == 1
    print("Recovered", messages(done)[-1]["content"])
    # Interrupt an actual running turn. A turn ID is required, not just a Thread.
    follow = lab.call(
        "say", ref=ref, key=key(), text="Use read_marker once more, then report its value."
    )
    lab.wait(ref, "waiting")
    print("Explicit stop", lab.call("stop", key=key(), ref=ref, turn=follow["turn"]))
    lab.wait(ref, "interrupted")
    follow = lab.call(
        "say", ref=ref, key=key(), text="Call read_marker once, then give the result in one sentence."
    )
    active = lab.wait(ref, "waiting")
    ack = key()
    with lab.stream("watch", ref=ref) as stream:
        assert approval(stream()) == approval(active)
        lab.call(
            "answer",
            key=ack,
            ref=ref,
            turn=follow["turn"],
            request=approval(active)["id"],
            approved=True,
        )
        assert stream()["status"] == "running"
        stop(lab.link)
        try:
            while stream():
                pass
        except (EOFError, OSError):
            print("Open stream lost")
    local, offline = lab.catalog()
    assert "unreachable" in offline["error"] and local["owner"] == lab.local
    print("Offline", offline["error"])
    local_work = lab.call(
        "new",
        local=True,
        key=key(),
        project=local["projects"][0]["id"],
        text='Reply with just "local ready". Do not call tools.',
    )
    lab.wait(local_work["ref"], "completed", local=True)
    print("Offline view", lab.rex(lab.mac, "capture", "-s", "Garden", "--trim")[-300:])
    lab.bridge()
    lab.ready()
    print("Reconciled receipt", lab.call("receipt", key=ack))
    assert lab.call("receipt", key=ack)["request"]["request"] == approval(active)["id"]
    recovered = lab.wait(ref, "completed")
    assert recovered["provider"] == provider
    assert len([m for m in messages(recovered) if m["role"] == "user"]) == 3
    assert (
        len(
            [m for m in messages(recovered) if m.get("content") == "Linux-basil" and m["role"] == "tool"]
        )
        == 2
    )
    time.sleep(1.4)
    print("Reattached view", lab.rex(lab.mac, "capture", "-s", "Garden", "--trim")[-420:])
    stop(lab.linux_rex)
    lab.linux()
    assert lab.api(lab.peer, "server.status")["host_id"] == lab.host_id
    if lab.fwd.poll() is not None:
        print("Forward exited on Rex restart", lab.fwd.returncode)
        lab.forward()
    lab.ready()
    assert messages(lab.call("watch", ref=ref)) == messages(recovered)
    print("Rex restart preserved history")
    lab.rex(lab.peer, "kill", lab.tunnel)
    print("Tunnel deleted, forward exit", lab.fwd.wait(timeout=10))
    assert not lab.path.exists()
    print(lab.catalog()[1]["error"])
    lab.forward()
    lab.ready()
    assert messages(lab.call("watch", ref=ref)) == messages(recovered)
    lab.call(
        "say",
        key=key(),
        ref=ref,
        text="Use commission_marker once to ask the Mac child for its marker. Report its Thread reference. Do not call other tools.",
    )
    proposal = lab.wait(ref, "waiting")
    interrupt = approval(proposal)
    print("Commission", interrupt["message"])
    assert lab.local in interrupt["message"]
    lab.call("answer", key=key(), ref=ref, turn=proposal["turn"], request=interrupt["id"], approved=True)
    parent = lab.wait(ref, "completed")
    child = event(parent, "STATE_SNAPSHOT")["snapshot"]["weave"]["child"]
    assert child.startswith(lab.local + "/")
    result = lab.wait(child, "completed", local=True)
    assert result["parent"] == ref
    assert [m["content"] for m in messages(result) if m["role"] == "tool"] == ["Mac-fern"]
    print("Parent", ref, "child", child, messages(result)[-1]["content"])
    assert len(lab.catalog()[0]["threads"]) == 2
    # A different failure from Rex restart. The provider session is ephemeral.
    last = lab.call("say", key=key(), ref=ref, text="Call read_marker once and report its value.")
    pending = lab.wait(ref, "waiting")
    stop(lab.agent)
    lab.agent = lab.service("node agent.mjs serve a --delegate " + lab.local)
    lab.ready()
    history = lab.call("watch", ref=ref)
    assert history["detached"] and history["status"] == "unknown"
    assert event(history, "STATE_SNAPSHOT")["snapshot"]["weave"]["uncertain"] == approval(pending)
    assert lab.call("receipt", key=last["key"])["ref"] == ref
    assert "error" in lab.call(
        "answer", key=key(), ref=ref, turn=last["turn"], request=approval(pending)["id"], approved=True
    )
    assert messages(history) == messages(pending)
    print("Authority restart retained request and receipt, fenced stale answer")
    print("PASS")


def main():
    if not __debug__:
        raise RuntimeError("Enable Python assertions")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("host", choices=["homelab"])
    parser.add_argument(
        "--interactive", action="store_true", help="open the navigator instead of spending model calls"
    )
    args = parser.parse_args()
    os.umask(0o077)
    with tempfile.TemporaryDirectory(prefix="wx-", dir="/tmp") as d, contextlib.ExitStack() as stack:
        lab = Lab(stack, d, args.host)
        lab.setup()
        if args.interactive:
            lab.view()
            print("Rex Session Garden. Use this additional local client or /quit to tear down.")
            sp.run(["node", HERE / "navigator.mjs", lab.root, lab.mac], env=lab.env, check=True)
        else:
            exercise(lab)


if __name__ == "__main__":
    main()
