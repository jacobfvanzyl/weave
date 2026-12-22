"""Run inside an empty disposable Linux container with private mounts.

Tests the installed PID 1, independent cancellation and forked writers.
No process selector below comes from the invoking host.
"""
import os
import pathlib
import subprocess
import time
import uuid

guard = "/usr/local/libexec/compute-task"


def launch(script):
    task = str(uuid.uuid4())
    work = pathlib.Path("/var/tmp/weave-work-" + task)
    home = pathlib.Path("/var/tmp/weave-env-" + task)
    for path in (work, home):
        path.mkdir(mode=0o700)
        os.chown(path, 23456, 23456)
    cmd = ["/usr/bin/unshare", "--mount", "--pid", "--fork", "--mount-proc",
           "--kill-child", "--", guard, "run", task,
           "/usr/bin/setpriv", "--reuid=23456", "--regid=23456", "--clear-groups",
           "--no-new-privs", "--", "/usr/bin/env", "-i", "-C", str(work),
           "/usr/bin/timeout", "--foreground", "--kill-after=3s", "3600s",
           "/usr/bin/env", "-i", "HOME=" + str(home), "PATH=/usr/bin:/bin",
           "/bin/bash", "-ec", script]
    return subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE), task, work


def wait_file(file, child):
    until = time.monotonic() + 10
    while not file.exists():
        assert child.poll() is None, (file, child.returncode)
        assert time.monotonic() < until
        time.sleep(0.025)


def proof(task, expected):
    assert subprocess.check_output([guard, "verify", task]) == ("stopped %d\n" % expected).encode()


survivor, first, a = launch("""test "$(id -u)" = 23456
printf ready > ready
while ! test -f go; do sleep 0.025; done
printf survived""")
wait_file(a / "ready", survivor)
cancelled, second, b = launch("""test ! -e %s/ready
setsid sh -c 'trap "" TERM; sleep 0.8; echo leaked > late' </dev/null >/dev/null 2>&1 &
printf ready > ready
sleep 45""" % a)
wait_file(b / "ready", cancelled)
assert subprocess.run([guard, "verify", second], check=False).returncode != 0
assert subprocess.check_output([guard, "TERM", second]) == b"requested\n"
code = cancelled.wait(timeout=8)
assert code != 0
proof(second, code)
assert survivor.poll() is None
failed, third, c = launch("""setsid sh -c 'echo ready > child; sleep 0.8; echo leaked > late' </dev/null >/dev/null 2>&1 &
while ! test -f child; do sleep 0.025; done
printf dirty > change; exit 7""")
assert failed.wait(timeout=5) == 7
proof(third, 7)
assert (c / "change").read_bytes() == b"dirty"
time.sleep(1)
assert not (b / "late").exists() and not (c / "late").exists()
assert survivor.poll() is None
(a / "go").touch()
assert survivor.communicate(timeout=5)[0] == b"survived"
proof(first, 0)
print("parallel Linux tasks, hidden siblings, cancellation, adopted descendants, exit 7 and proofs verified")
