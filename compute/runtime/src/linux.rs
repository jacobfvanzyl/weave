// Image-only entry points. The owner installs each wrapper and binary.
// The task account has no privilege to enter the root-only operations.
mod task;
use crate::files::*;
use anyhow::Context;
use anyhow::Result;
use anyhow::bail;
use anyhow::ensure;
use rustix::fs::*;
use serde::Deserialize;
use serde_json::Value;
use serde_json::json;
use std::fs;
use std::fs::File;
use std::io::Read;
use std::io::Write;
use std::net::Shutdown;
use std::os::unix::fs::MetadataExt;
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::process::Command;
use std::process::Stdio;
use std::time::Duration;
pub use task::task;

fn trusted(path: &str) -> Result<fs::Metadata> {
    let s = fs::symlink_metadata(path)?;
    ensure!(
        !s.is_symlink() && s.uid() == 0 && s.mode() & 0o022 == 0,
        "untrusted path"
    );
    Ok(s)
}
fn privileged(wrapper: &str) -> Result<()> {
    // SAFETY: each invocation is a fresh, single-threaded process.
    unsafe {
        ensure!(libc::geteuid() == 0, "root required");
        libc::umask(0o077);
    }
    for p in [
        "/usr",
        "/usr/local",
        "/usr/local/libexec",
        "/usr/local/libexec/weave-runtime",
        wrapper,
    ] {
        trusted(p)?;
    }
    Ok(())
}
fn reference(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b,b'a'..=b'f'|b'0'..=b'9'))
}
fn id(s: &str) -> bool {
    s.len() == 36 && s.bytes().all(|b| matches!(b,b'a'..=b'f'|b'0'..=b'9'|b'-'))
}
fn create(path: &str) -> Result<()> {
    match fs::create_dir(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
        Err(e) => Err(e.into()),
    }
}
pub fn directory(args: &[String]) -> Result<()> {
    privileged("/usr/local/libexec/compute-directory")?;
    ensure!(args.len() == 1 && reference(&args[0]), "bad reference");
    let program = "/usr/local/libexec/pandofs-attach";
    trusted(program)?;
    let base = format!("/var/tmp/compute-{}", args[0]);
    create(&base)?;
    ensure!(trusted(&base)?.is_dir(), "invalid root");
    let lock = open(
        &base,
        OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW,
        Mode::empty(),
    )?;
    flock(&lock, FlockOperation::NonBlockingLockExclusive)?;
    // Keep the lock across exec. The task account may only traverse the parent.
    rustix::io::fcntl_setfd(&lock, rustix::io::FdFlags::empty())?;
    fchmod(&lock, Mode::from_raw_mode(0o711))?;
    let root = format!("{base}/work");
    create(&root)?;
    let work = fs::symlink_metadata(&root)?;
    ensure!(
        work.is_dir() && matches!(work.uid(), 0 | 23456),
        "invalid work directory"
    );
    Err(Command::new(program)
        .args([root, format!("{base}/journal")])
        .env_clear()
        .current_dir("/")
        .exec()
        .into())
}

#[derive(Deserialize)]
struct Request {
    id: String,
    action: String,
    #[serde(default)]
    control: Value,
    #[serde(default)]
    size: Value,
    #[serde(default)]
    deadline: Value,
    #[serde(default)]
    argv: Vec<String>,
    #[serde(default)]
    r#ref: String,
}

pub fn control() -> Result<()> {
    privileged("/usr/local/libexec/sandbox-control")?;
    let req: Request = serde_json::from_reader(std::io::stdin().lock())?;
    ensure!(
        uuid::Uuid::parse_str(&req.id)?.to_string() == req.id,
        "invalid run"
    );
    let run = format!("/var/lib/weave-runs/{}", req.id);
    if req.action == "start" {
        ensure!(
            reference(&req.r#ref) && !req.argv.is_empty() && !req.deadline.is_null(),
            "invalid launch"
        );
        let cwd = format!("/var/tmp/compute-{}/work", req.r#ref);
        let info = fs::symlink_metadata(&cwd)?;
        ensure!(info.uid() == 23456 && info.is_dir(), "invalid checkout");
        let tools = names(&File::open("/usr/local/rustup/toolchains")?)?;
        ensure!(tools.len() == 1, "expected one toolchain");
        let mut argv: Vec<String> = [
            "/usr/bin/setpriv",
            "--reuid=23456",
            "--regid=23456",
            "--clear-groups",
            "--no-new-privs",
            "--",
            "/usr/bin/env",
            "-i",
            "HOME=/home/work",
            "TERM=xterm-256color",
            "LANG=C.UTF-8",
            "PATH=/usr/local/cargo/bin:/usr/local/bin:/usr/bin:/bin",
            "RUSTUP_HOME=/usr/local/rustup",
            "CARGO_HOME=/home/work/.cargo",
            "CARGO_NET_OFFLINE=true",
            "npm_config_offline=true",
        ]
        .into_iter()
        .map(String::from)
        .collect();
        argv.push(format!("RUSTUP_TOOLCHAIN={}", tools[0]));
        argv.extend(req.argv);
        let payload = json!({"id":req.id,"cwd":cwd,"dev":info.dev().to_string(),"ino":info.ino().to_string(),
            "argv":argv,"size":req.size,"deadline":req.deadline});
        fs::create_dir(&run)?;
        let mut cmd = Command::new("/usr/local/libexec/compute");
        cmd.arg("__supervise")
            .current_dir(run)
            .env_clear()
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        // SAFETY: setsid is async-signal-safe. The detached supervisor owns
        // the run and its receipt after this launcher exits.
        unsafe {
            cmd.pre_exec(|| {
                if libc::setsid() < 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let mut child = cmd.spawn()?;
        child
            .stdin
            .take()
            .context("supervisor unavailable")?
            .write_all(&serde_json::to_vec(&payload)?)?;
        return Ok(());
    }
    let state = match fs::read(format!("{run}/state.json")) {
        Ok(state) => state,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            println!("missing");
            return Ok(());
        }
        Err(e) => return Err(e.into()),
    };
    match req.action.as_str() {
        "read" => std::io::stdout().write_all(&state)?,
        "control" => {
            let info: Value = serde_json::from_slice(&state)?;
            let mut sock = UnixStream::connect(info["socket"].as_str().context("missing socket")?)?;
            sock.set_read_timeout(Some(Duration::from_secs(2)))?;
            sock.set_write_timeout(Some(Duration::from_secs(2)))?;
            sock.write_all(&serde_json::to_vec(&req.control)?)?;
            sock.shutdown(Shutdown::Write)?;
            let mut reply = [0; 32];
            let n = sock.read(&mut reply)?;
            std::io::stdout().write_all(&reply[..n])?;
        }
        _ => bail!("invalid action"),
    }
    Ok(())
}

// Only after the writer barrier. Pin directories even when a cache made
// them unreadable. Unlink links themselves and never chmod their targets.
pub fn clean(args: &[String]) -> Result<()> {
    ensure!(
        args.len() == 1 && args[0].strip_prefix("weave-env-").is_some_and(id),
        "invalid lease"
    );
    fn remove(d: &File, n: &str) -> Result<()> {
        let Some(st) = status(d, n)? else {
            return Ok(());
        };
        if kind(&st) == FileType::Directory {
            use std::os::fd::AsRawFd;
            let pinned = openat(
                d,
                n,
                OFlags::DIRECTORY | OFlags::PATH | OFlags::NOFOLLOW | OFlags::CLOEXEC,
                Mode::empty(),
            )?;
            let path = format!("/proc/self/fd/{}", pinned.as_raw_fd());
            chmodat(CWD, path.as_str(), Mode::RWXU, AtFlags::empty())?;
            let folder = File::open(path)?;
            for child in names(&folder)? {
                remove(&folder, &child)?
            }
            unlinkat(d, n, AtFlags::REMOVEDIR)?;
        } else {
            unlinkat(d, n, AtFlags::empty())?;
        }
        Ok(())
    }
    remove(&File::open("/var/tmp")?, &args[0])
}
