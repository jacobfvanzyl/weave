"""Compare isolated direct receivers with identical, already buffered PFA1 inputs."""
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import tempfile
from time import perf_counter_ns

if os.environ.get("COMPUTE_TEST_IMAGE") != "1" or not __debug__:
    raise RuntimeError("Requires a disposable test image and enabled assertions")

pair = secrets.token_hex(32)
tools = Path("/usr/local/libexec")
baseline = tools / "pandofs-attach-baseline"
current = tools / "pandofs-attach-control"


with tempfile.TemporaryDirectory() as folder:
    root = Path(folder)
    source = shutil.copytree("/work/archive", root / "source", symlinks=True)
    receivers = {"baseline": baseline, "current": current}
    for name in receivers:
        (root / name).mkdir()

    def run(name, kind, body=b"", **fields):
        binary = current if name == "source" else receivers[name]
        request = dict(version=1, scope="test", pair=pair, kind=kind, quiescent=True,
                       side="left" if name == "source" else "right", **fields)
        payload = json.dumps(request).encode() + b"\n" + body
        args = [binary, root / name, root / (name + "-state")]
        start = perf_counter_ns()
        reply = subprocess.run(args, env={}, input=payload, stdout=subprocess.PIPE, check=True)
        elapsed = perf_counter_ns() - start
        return (reply.stdout if kind == "send" else json.loads(reply.stdout)), elapsed

    base = None
    (source / "profile-keep").write_bytes(b"ok\n")
    for trial in range(11):
        (source / "profile-edit").write_bytes(f"{trial:05d}\n".encode())
        meta = dict(operation=f"edit-{trial}", base=base)
        plan, _ = run("source", "plan", **meta)
        assert plan["state"] == "ready"
        flags = dict(expectedRoot=plan["root"], deletes=plan["deletes"], **meta)
        incoming, _ = run("source", "send", **flags)
        sample = dict(trial=trial, wire=len(incoming))
        replies = []
        for name in (receivers if trial % 2 else reversed(receivers)):
            answer, elapsed = run(name, "receive", incoming, **flags)
            assert answer["state"] == "applied" and answer["root"] == plan["root"]
            sample[name] = elapsed
            replies.append(answer)
        assert replies[0] == replies[1]
        ack, _ = run("source", "ack", receipt=replies[0]["receipt"], **meta)
        assert ack["state"] == "applied"
        base = plan["root"]
        if trial:
            print(json.dumps(sample))
