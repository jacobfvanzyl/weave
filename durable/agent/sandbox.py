"""Unprivileged Linux commands and macOS file tools for a trusted checkout.

The service supplies a clean environment, a private scratch directory and pipes.
No network, user home, service socket or credential directory is granted. This
doesn't hide metadata from stat(2) and isn't a VM for hostile multi-tenant code.
"""
import ctypes as c
import errno
import os
import platform
import resource
import sys


def require(result):
    if result < 0:
        raise OSError(c.get_errno(), "Weave Agent sandbox unavailable")
    return result


def restrict(media=None):
    if sys.platform == "darwin" and os.environ.get("WEAVE_SANDBOX_FILES") == "1":
        # File tools and revision pins only. No exec (including the local
        # shell), network or access to the service's credentials or journal.
        lib = c.CDLL("/usr/lib/libsandbox.dylib")
        error = c.c_char_p()
        profile = b"""(version 1)(deny default)
            (allow file-read-metadata)
            (allow file-read* file-write* (subpath (param "ROOT")))
            (allow file-read* (subpath "/System/Library") (subpath "/usr/lib")
                (subpath "/Library/Developer/CommandLineTools"))"""
        args = (c.c_char_p * 3)(b"ROOT", os.getcwdb(), None)
        if lib.sandbox_init_with_parameters(profile, 0, args, c.byref(error)) != 0:
            raise RuntimeError("File sandbox unavailable")
        return
    if platform.machine() not in ("x86_64", "aarch64") or sys.platform != "linux":
        raise RuntimeError("Unsupported platform")
    libc = c.CDLL(None, use_errno=True)
    sec = c.CDLL("libseccomp.so.2", use_errno=True)
    create, add, enforce = 444, 445, 446  # Linux landlock_* on x86_64 and aarch64
    if libc.syscall(create, 0, 0, 1) < 3:
        raise RuntimeError("Landlock ABI 3 required")
    execute, write, read, listing = 1, 2, 4, 8
    all_fs = (1 << 15) - 1  # through LANDLOCK_ACCESS_FS_TRUNCATE
    # No block/character devices or filesystem sockets.
    work = all_fs & ~((1 << 6) | (1 << 9) | (1 << 11))
    handled = c.c_uint64(all_fs)
    rules = require(libc.syscall(create, c.byref(handled), c.sizeof(handled), 0))

    class Beneath(c.Structure):
        _pack_ = 1
        _fields_ = [("allowed", c.c_uint64), ("parent", c.c_int32)]

    def grant(path, rights):
        fd = os.open(path, os.O_PATH | os.O_CLOEXEC)
        try:
            require(libc.syscall(add, rules, 1, c.byref(Beneath(rights, fd)), 0))
        finally:
            os.close(fd)

    for directory in ("/usr/bin", "/usr/lib", "/usr/lib64", "/usr/share", "/usr/include"):
        if os.path.isdir(directory):
            grant(directory, read | execute | listing)
    for file in ("/etc/ld.so.cache", "/etc/localtime", "/etc/ssl/openssl.cnf", "/dev/urandom", "/dev/random"):
        if os.path.exists(file):
            grant(file, read)
    grant("/dev/null", read | write | (1 << 14))
    if media is None:
        grant(".", work)
        grant(os.environ["TMPDIR"], work)
    else:
        helper, modules, source = media
        grant(helper, read)
        grant(os.path.join(os.path.dirname(modules), "package.json"), read)
        grant(modules, read | execute | listing)
        grant(source, read)
    require(libc.prctl(38, 1, 0, 0, 0))  # PR_SET_NO_NEW_PRIVS
    require(libc.syscall(enforce, rules, 0))
    os.close(rules)

    # Landlock does not mediate metadata changes, signals, network sockets
    # or interprocess control. Keep anonymous pipes and socketpair for tests.
    sec.seccomp_init.restype = c.c_void_p
    ctx = c.c_void_p(sec.seccomp_init(0x7FFF0000))  # SCMP_ACT_ALLOW
    if not ctx:
        raise RuntimeError("seccomp unavailable")
    deny = 0x00050000 | errno.EPERM
    for name in """
        socket connect bind listen accept accept4 io_uring_setup
        setsid setpgid kill tkill tgkill rt_sigqueueinfo rt_tgsigqueueinfo
        ptrace pidfd_open pidfd_getfd pidfd_send_signal process_vm_readv process_vm_writev
        process_madvise process_mrelease kcmp perf_event_open userfaultfd bpf
        keyctl add_key request_key setns unshare mount umount2 open_by_handle_at
        chmod fchmodat fchmodat2 chown lchown fchownat setxattr lsetxattr removexattr
        lremovexattr utime utimes utimensat futimesat acct setpriority ioprio_set
        sched_setaffinity sched_setattr sched_setscheduler sched_setparam
        msgget msgsnd msgrcv msgctl semget semop semctl semtimedop shmget shmat shmctl
        mq_open mq_unlink inotify_add_watch fanotify_init
    """.split():
        number = sec.seccomp_syscall_resolve_name(name.encode())
        if number == -1:
            raise RuntimeError("Unrecognized seccomp syscall " + name)
        if number >= 0:
            require(sec.seccomp_rule_add(ctx, deny, number, 0))

    class Comparison(c.Structure):
        _fields_ = [("arg", c.c_uint), ("op", c.c_int), ("a", c.c_uint64), ("b", c.c_uint64)]

    # prlimit64 can change another process's resource limits. libc uses PID 0 for self.
    require(sec.seccomp_rule_add_array(ctx, deny, sec.seccomp_syscall_resolve_name(b"prlimit64"),
                                      1, c.byref(Comparison(0, 1, 0, 0))))
    require(sec.seccomp_load(ctx))
    sec.seccomp_release(ctx)
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    resource.setrlimit(resource.RLIMIT_FSIZE, (512 << 20, 512 << 20))
    resource.setrlimit(resource.RLIMIT_NOFILE, (1024, 1024))


if __name__ == "__main__":
    # The media helper decodes untrusted bytes with native libraries.
    # Grant it exactly one input, with no writable directory or network.
    node, helper, modules, source = sys.argv[1:5]
    restrict((helper, modules, source))
    os.execv(node, [node, helper, source, *sys.argv[5:]])
