// Only the new namespace's PID 1 can record an exit, and only after
// waitpid proves that every writer (including adopted children) is gone.
use super::*;
use std::ffi::CString;
use std::os::fd::AsRawFd;
use std::os::unix::process::ExitStatusExt;
use std::path::Path;
use std::time::Instant;

fn check(rc: i32) -> Result<()> {
    if rc < 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    Ok(())
}
fn mount(
    src: Option<&str>,
    dest: &str,
    kind: Option<&str>,
    flags: libc::c_ulong,
    options: Option<&str>,
) -> Result<()> {
    let src = src.map(CString::new).transpose()?;
    let dest = CString::new(dest)?;
    let kind = kind.map(CString::new).transpose()?;
    let options = options.map(CString::new).transpose()?;
    let ptr = |s: &Option<CString>| s.as_ref().map_or(std::ptr::null(), |s| s.as_ptr());
    // SAFETY: each optional parameter is NULL or an owned NUL-terminated string.
    check(unsafe {
        libc::mount(
            ptr(&src),
            dest.as_ptr(),
            ptr(&kind),
            flags,
            ptr(&options).cast(),
        )
    })
}
fn isolate(work: &str, home: &str) -> Result<()> {
    // SAFETY: this single-threaded process has already verified it is PID 1.
    check(unsafe { libc::unshare(libc::CLONE_NEWNS) })?;
    mount(None, "/", None, libc::MS_REC | libc::MS_PRIVATE, None)?;
    let mut pins = vec![];
    for p in [work, home] {
        let path = Path::new(p);
        if let Some(parent) = path.parent()
            && parent != Path::new("/var/tmp")
        {
            ensure!(
                trusted(parent.to_str().context("invalid parent")?)?.is_dir(),
                "untrusted parent"
            );
        }
        let fd = open(
            path,
            OFlags::PATH | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::empty(),
        )?;
        ensure!(fstat(&fd)?.st_uid == 23456, "invalid owner");
        pins.push((path, fd));
    }
    mount(
        Some("tmpfs"),
        "/var/tmp",
        Some("tmpfs"),
        libc::MS_NOSUID | libc::MS_NODEV,
        Some("mode=1777"),
    )?;
    for (path, fd) in pins {
        if let Some(parent) = path.parent()
            && parent != Path::new("/var/tmp")
        {
            fs::create_dir(parent)?;
            chmodat(CWD, parent, Mode::from_raw_mode(0o711), AtFlags::empty())?;
        }
        fs::create_dir(path)?;
        mount(
            Some(&format!("/proc/self/fd/{}", fd.as_raw_fd())),
            path.to_str().context("bad mount")?,
            None,
            libc::MS_BIND,
            None,
        )?;
    }
    std::env::set_current_dir("/var/tmp")?;
    Ok(())
}
fn reap() -> Result<()> {
    loop {
        // SAFETY: PID 1 waits only on its namespace's children. No status pointer.
        let child = unsafe { libc::waitpid(-1, std::ptr::null_mut(), libc::WNOHANG) };
        if child > 0 {
            continue;
        }
        if child < 0 {
            let err = std::io::Error::last_os_error();
            match err.raw_os_error() {
                Some(libc::ECHILD) => return Ok(()),
                Some(libc::EINTR) => continue,
                _ => return Err(err.into()),
            }
        }
        for field in fs::read_to_string("/proc/1/task/1/children")?.split_whitespace() {
            let pid = field.parse::<i32>()?;
            ensure!(pid > 1, "invalid child");
            // SAFETY: positive PID read from this namespace's own children.
            if unsafe { libc::kill(pid, libc::SIGKILL) } < 0 {
                let err = std::io::Error::last_os_error();
                if err.raw_os_error() != Some(libc::ESRCH) {
                    return Err(err.into());
                }
            }
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}
fn validate(args: &[String]) -> Result<(&str, &str)> {
    let prefix = [
        "/usr/bin/setpriv",
        "--reuid=23456",
        "--regid=23456",
        "--clear-groups",
        "--no-new-privs",
        "--",
        "/usr/bin/env",
        "-i",
        "-C",
    ];
    let timeout = [
        "/usr/bin/timeout",
        "--foreground",
        "--kill-after=3s",
        "3600s",
        "/usr/bin/env",
        "-i",
    ];
    let at = prefix.len() + 1;
    ensure!(
        args.len() > at + timeout.len()
            && args[..prefix.len()] == prefix
            && args[at..at + timeout.len()] == timeout,
        "invalid launcher"
    );
    let work = &args[prefix.len()];
    ensure!(
        work.strip_prefix("/var/tmp/weave-work-").is_some_and(id)
            || work
                .strip_prefix("/var/tmp/compute-")
                .and_then(|s| s.strip_suffix("/work"))
                .is_some_and(reference),
        "invalid work path"
    );
    let home = args[at + timeout.len()]
        .strip_prefix("HOME=")
        .context("missing home")?;
    ensure!(
        home.strip_prefix("/var/tmp/weave-env-").is_some_and(id),
        "invalid home"
    );
    Ok((work, home))
}
fn run(args: &[String], ticket: &str) -> Result<i32> {
    ensure!(
        std::process::id() == 1 && fs::read_link("/proc/self")? == Path::new("1"),
        "private PID namespace required"
    );
    let (work, home) = validate(args)?;
    fs::create_dir(ticket)?;
    isolate(work, home)?;
    let mut cmd = Command::new(&args[0]);
    cmd.args(&args[1..]).env_clear();
    // SAFETY: umask is async-signal-safe and applied only in the child.
    unsafe {
        cmd.pre_exec(|| {
            libc::umask(0o022);
            Ok(())
        });
    }
    let mut child = cmd.spawn()?;
    let mut stop = None;
    let status = loop {
        if let Some(result) = child.try_wait()? {
            break result;
        }
        if Path::new(&format!("{ticket}.KILL")).try_exists()?
            || stop.is_some_and(|t| Instant::now() >= t)
        {
            child.kill()?;
        } else if stop.is_none() && Path::new(&format!("{ticket}.TERM")).try_exists()? {
            // SAFETY: our own child has not yet been reaped.
            unsafe {
                libc::kill(child.id() as i32, libc::SIGTERM);
            }
            stop = Some(Instant::now() + Duration::from_secs(2));
        }
        std::thread::sleep(Duration::from_millis(50));
    };
    reap()?;
    let code = status
        .code()
        .unwrap_or_else(|| 128 + status.signal().unwrap_or(0));
    replace(
        &File::open(ticket)?,
        "exit",
        code.to_string().as_bytes(),
        Mode::RUSR | Mode::WUSR,
        Publication::Checked(None),
        &mut false,
    )?;
    Ok(code)
}
pub fn task(args: &[String]) -> Result<()> {
    privileged("/usr/local/libexec/compute-task")?;
    trusted("/var")?;
    trusted("/var/lib")?;
    ensure!(args.len() >= 2 && id(&args[1]), "invalid task");
    let root = "/var/lib/weave-compute";
    create(root)?;
    let s = trusted(root)?;
    ensure!(s.is_dir() && s.mode() & 0o077 == 0, "invalid receipts");
    let ticket = format!("{root}/{}", args[1]);
    match args[0].as_str() {
        "run" => std::process::exit(run(&args[2..], &ticket)?),
        "TERM" | "KILL" if args.len() == 2 => {
            fs::OpenOptions::new()
                .append(true)
                .create(true)
                .open(format!("{ticket}.{}", args[0]))?;
            println!("requested");
        }
        "verify" if args.len() == 2 => {
            let code = fs::read_to_string(format!("{ticket}/exit"))?.parse::<u8>()?;
            println!("stopped {code}");
        }
        _ => bail!("invalid task control"),
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn launch_requires_both_lease_paths_and_the_privilege_drop() {
        let mut args: Vec<_> = concat!(
            "/usr/bin/setpriv --reuid=23456 --regid=23456 --clear-groups --no-new-privs -- ",
            "/usr/bin/env -i -C /var/tmp/weave-work-00000000-1111-2222-3333-444444444444 ",
            "/usr/bin/timeout --foreground --kill-after=3s 3600s /usr/bin/env -i ",
            "HOME=/var/tmp/weave-env-11111111-1111-1111-1111-111111111111 /bin/bash"
        )
        .split_whitespace()
        .map(String::from)
        .collect();
        assert!(validate(&args).is_ok());
        for n in 0..=16 {
            assert!(validate(&args[..n]).is_err());
        }
        for i in [1, 2, 4, 9, 13, 16] {
            let old = std::mem::replace(&mut args[i], "../untrusted".into());
            assert!(validate(&args).is_err());
            args[i] = old;
        }
        args[9] = format!("/var/tmp/compute-{}/work", "1".repeat(64));
        assert!(validate(&args).is_ok());
    }
}
