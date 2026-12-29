"""Exercise the installed verifier inside an isolated test image only."""
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import tempfile
from time import perf_counter_ns

if os.environ.get("COMPUTE_TEST_IMAGE") != "1" or os.geteuid() != 0:
    raise RuntimeError("Requires a throwaway test image")

pair = secrets.token_hex(32)
target = Path("/var/tmp/compute-" + pair)
assert not os.path.lexists(target)
with tempfile.TemporaryDirectory() as folder:
    path = Path(folder)
    left = path / "left"
    left.mkdir()
    (left / "in").write_text("from Git")
    (left / "nested").mkdir()
    (left / "nested" / "other").write_text("control")
    depth = int(os.environ.get("HANDOVER_PROFILE_DEPTH", "0"))
    if depth:
        assert 1 <= depth <= 16
        parent = left.joinpath(*(["level"] * depth))
        parent.mkdir(parents=True)
        for index in range(512):
            (parent / str(index)).write_bytes(b"x" * 64)
    source = ["/usr/local/libexec/pandofs-attach", left, path / "journal"]
    remote = ["/usr/local/libexec/compute-directory", pair]

    def invoke(direction, kind, data=b"", endpoint=None, **kwargs):
        line = json.dumps(dict(version=1, pair=pair, scope="test", side=direction,
                               quiescent=True, kind=kind, **kwargs)) + "\n"
        result = subprocess.run(endpoint or (source if direction == "left" else remote),
                                env={}, input=line.encode() + data, stdout=subprocess.PIPE, check=True)
        return result.stdout if kind == "send" else json.loads(result.stdout)

    def copy(sender, receiver, op, base):
        meta = dict(operation=op, base=base)
        check = invoke(sender, "plan", **meta)
        assert check["state"] == "ready"
        flags = dict(expectedRoot=check["root"], deletes=check["deletes"], **meta)
        incoming = invoke(sender, "send", **flags)
        answer = invoke(receiver, "receive", incoming, **flags)
        assert answer["state"] == "applied", answer
        assert invoke(sender, "ack", receipt=answer["receipt"], **meta)["state"] == "applied"
        return check["root"]

    name = "first"
    base = None
    try:
        for i in range(2):
            pin = copy("left", "right", name, base)
            proof = invoke("right", "handover", operation=name, base=pin,
                           expectedRoot=pin, uid=23456, gid=23456)
            assert proof["state"] == "applied", proof
            assert proof["ownership"] == {"uid": 23456, "gid": 23456}
            if depth and i == 0:
                # The original incoming operation is settled. No command has
                # run yet. Compare identical owner checks in alternating order.
                plain = ["/usr/local/libexec/compute-directory-control", pair]
                baseline = ["/usr/local/libexec/compute-directory-baseline", pair]
                endpoints = [plain, remote]
                if os.environ.get("HANDOVER_BASELINE") == "1":
                    endpoints.insert(0, baseline)
                for trial in range(10):
                    sample = {"depth": depth}
                    for endpoint in (endpoints if trial % 2 == 0 else reversed(endpoints)):
                        start = perf_counter_ns()
                        report = invoke("right", "handover", endpoint=endpoint, operation=name,
                                        base=pin, expectedRoot=pin, uid=23456, gid=23456)
                        elapsed = perf_counter_ns() - start
                        clocks = report.pop("handoverProfile", None)
                        assert report == {k: v for k, v in proof.items() if k != "handoverProfile"}
                        if endpoint is remote:
                            assert clocks and "chown" not in clocks and "sync" not in clocks
                            sample.update(profileNs=elapsed, phases=clocks)
                        else:
                            assert clocks is None
                            sample["baselineNs" if endpoint is baseline else "controlNs"] = elapsed
                    print(json.dumps(sample))
            control = invoke("right", "verify", operation=name, base=pin, expectedRoot=pin)
            assert control["root"] == pin and control["state"] == "applied"
            command = """[ ! -w .. ]
[ ! -r ../journal ]
[ ! -w /usr/local/libexec/compute-directory ]
[ "$(cat in)" = "from Git" ]
[ "$(cat nested/other)" = control ]
printf x >>nested/answer
chmod 600 nested/answer
exit 7"""
            result = subprocess.run(["/usr/bin/setpriv", "--reuid=23456", "--regid=23456",
                                     "--clear-groups", "--no-new-privs", "--", "/bin/sh", "-ec", command],
                                    env={"PATH": "/usr/bin:/bin"}, cwd=target / "work")
            assert result.returncode == 7
            base = copy("right", "left", "return-" + name, pin)
            assert (left / "nested" / "answer").read_text() == "x" * (i + 1)
            name = "reused"
        print("Linux verifier and UID-separated command, initial and reused copy passed")
    finally:
        if target.is_dir() and not target.is_symlink():
            shutil.rmtree(target)
