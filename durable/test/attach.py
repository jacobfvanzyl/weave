"""Drive the interactive Rust client over an isolated PTY, including raw mode."""

import fcntl
import os
import pty
import select
import struct
import subprocess
import sys
import termios
import time

master, slave = pty.openpty()
initial = termios.tcgetattr(slave)
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 31, 88, 0, 0))


def read_until(marker):
    deadline = time.monotonic() + 6
    screen = bytearray()
    while marker not in screen:
        left = deadline - time.monotonic()
        if left <= 0 or not select.select([master], [], [], left)[0]:
            raise RuntimeError(f"missing {marker!r} in {screen[-500:]!r}")
        screen.extend(os.read(master, 4096))


with subprocess.Popen(
    [sys.argv[1], "process", "attach", sys.argv[2]],
    stdin=slave,
    stdout=slave,
    stderr=slave,
    start_new_session=True,
) as client:
    try:
        read_until(b"Ctrl-] detaches")
        assert not (termios.tcgetattr(slave)[3] & termios.ICANON)
        # Match the result, never just the PTY's echo of the line.
        os.write(master, b"printf 'interactive-%s\\n' typing\r")
        read_until(b"interactive-typing")
        os.write(master, b"\x1d")
        assert client.wait(timeout=3) == 0
        assert termios.tcgetattr(slave) == initial
    finally:
        if client.poll() is None:
            client.kill()

os.close(master)
os.close(slave)
