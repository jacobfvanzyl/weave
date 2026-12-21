//! One detached, local command. The caller owns the private working and
//! receipt directories. Neither a CLI nor a Node process must stay attached.
use std::collections::VecDeque;
use std::fs;
use std::fs::File;
use std::io;
use std::io::Read;
use std::io::Write;
use std::os::fd::AsRawFd;
use std::os::fd::FromRawFd;
use std::os::unix::fs::MetadataExt;
use std::os::unix::fs::OpenOptionsExt;
use std::os::unix::net::UnixListener;
use std::os::unix::process::CommandExt;
use std::os::unix::process::ExitStatusExt;
use std::path::PathBuf;
use std::process::Command;
use std::process::Stdio;
use std::sync::mpsc;
use std::thread;
use std::time::Duration;
use std::time::SystemTime;

use anyhow::Context;
use anyhow::Result;
use anyhow::ensure;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use serde::Deserialize;
use serde::Serialize;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Launch {
    id: String,
    argv: Vec<String>,
    cwd: PathBuf,
    dev: String,
    ino: String,
    size: Option<Size>,
    deadline: Option<u64>,
}
#[derive(Deserialize, Clone, Copy)]
struct Size {
    columns: u16,
    rows: u16,
}
impl Size {
    fn window(self) -> Result<libc::winsize> {
        ensure!(self.columns > 0 && self.rows > 0, "invalid terminal size");
        Ok(libc::winsize {
            ws_col: self.columns,
            ws_row: self.rows,
            ws_xpixel: 0,
            ws_ypixel: 0,
        })
    }
}
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
enum Control {
    Stop,
    Resize { size: Size },
    Write { data: String },
}

#[derive(Serialize)]
struct Frame {
    stream: &'static str,
    offset: u64,
    data: String,
}
#[derive(Serialize)]
struct State {
    id: String,
    socket: PathBuf,
    frames: VecDeque<Frame>,
    stdout: u64,
    stderr: u64,
    exit: Option<serde_json::Value>,
}
impl State {
    fn save(&self) -> Result<()> {
        let mut file = File::options()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open("state.tmp")?;
        serde_json::to_writer(&mut file, self)?;
        file.sync_data()?;
        fs::rename("state.tmp", "state.json")?;
        File::open(".")?.sync_all()?;
        Ok(())
    }
    fn append(&mut self, stream: &'static str, data: &[u8]) {
        let offset = if stream == "stderr" {
            &mut self.stderr
        } else {
            &mut self.stdout
        };
        let frame = Frame {
            stream,
            offset: *offset,
            data: STANDARD.encode(data),
        };
        *offset += data.len() as u64;
        self.frames.push_back(frame);
        while self.frames.len() > 512
            || self.frames.iter().map(|x| x.data.len()).sum::<usize>() > 176 * 1024
        {
            self.frames.pop_front();
        }
    }
}

fn terminal(size: Size, cmd: &mut Command) -> Result<File> {
    let (mut master, mut slave) = (-1, -1);
    let mut window = size.window()?;
    // SAFETY: openpty initializes both descriptors on success. No name
    // buffer or termios override is supplied.
    if unsafe {
        libc::openpty(
            &mut master,
            &mut slave,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &raw mut window,
        )
    } < 0
    {
        return Err(io::Error::last_os_error().into());
    }
    // SAFETY: openpty returned distinct owned descriptors.
    let (master, slave) = unsafe { (File::from_raw_fd(master), File::from_raw_fd(slave)) };
    for file in [&master, &slave] {
        // SAFETY: both owned descriptors remain open.
        if unsafe { libc::fcntl(file.as_raw_fd(), libc::F_SETFD, libc::FD_CLOEXEC) } < 0 {
            return Err(io::Error::last_os_error().into());
        }
    }
    cmd.stdin(slave.try_clone()?)
        .stdout(slave.try_clone()?)
        .stderr(slave);
    Ok(master)
}

type Output = mpsc::SyncSender<io::Result<(&'static str, Vec<u8>)>>;
fn pump(mut file: impl Read + Send + 'static, stream: &'static str, sender: Output) {
    thread::spawn(move || {
        let mut buf = [0u8; 8192];
        loop {
            match file.read(&mut buf) {
                Ok(0) => return,
                Ok(n) => {
                    if sender.send(Ok((stream, buf[..n].to_vec()))).is_err() {
                        return;
                    }
                }
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(10));
                }
                Err(e) if stream == "terminal" && e.raw_os_error() == Some(libc::EIO) => return,
                Err(e) => {
                    let _ = sender.send(Err(e));
                    return;
                }
            }
        }
    });
}

#[cfg(target_os = "macos")]
fn members(leader: i32) -> Result<Vec<i32>> {
    let mut pids = vec![0i32; 65536];
    // SAFETY: the buffer length is in bytes.
    let n = unsafe {
        libc::proc_listallpids(
            pids.as_mut_ptr().cast(),
            std::mem::size_of_val(&pids[..]) as i32,
        )
    };
    ensure!(
        n > 0 && (n as usize) < pids.len(),
        "incomplete process list"
    );
    pids.truncate(n as usize);
    let mut result = Vec::new();
    for pid in pids.into_iter().filter(|&p| p > 0) {
        // SAFETY: query only. A PTY session can contain multiple job groups.
        let sid = unsafe { libc::getsid(pid) };
        if sid == leader {
            result.push(pid);
        }
        if sid < 0 && io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH) {
            return Err(io::Error::last_os_error().into());
        }
    }
    Ok(result)
}

// Kill only our own unreaped children. On Linux the subreaper adopts
// grandchildren even when they leave the original process group. Repeat
// until ECHILD, so a concurrent fork cannot outlive a cancelled command.
#[cfg(target_os = "linux")]
fn stop_children(_: i32, _: bool) -> Result<()> {
    let children = fs::read_to_string("/proc/thread-self/children")?;
    for child in children.split_whitespace() {
        let pid = child.parse::<i32>()?;
        ensure!(pid > 0, "invalid child");
        // SAFETY: the supervisor is single threaded with respect to waitpid.
        // Its unreaped children cannot be replaced before this signal.
        unsafe {
            libc::kill(pid, libc::SIGKILL);
        }
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn stop_children(leader: i32, reaped: bool) -> Result<()> {
    let pids = members(leader)?;
    ensure!(
        !reaped || !pids.contains(&leader),
        "session identity changed"
    );
    for pid in pids {
        // SAFETY: recheck session membership immediately before signalling.
        unsafe {
            if libc::getsid(pid) == leader {
                libc::kill(pid, libc::SIGKILL);
            }
        }
    }
    Ok(())
}

fn quiescent(_leader: i32) -> Result<bool> {
    #[cfg(target_os = "linux")]
    loop {
        // SAFETY: the leader has already been reaped. Catch adopted
        // descendants, including a helper that made its own session.
        let p = unsafe { libc::waitpid(-1, std::ptr::null_mut(), libc::WNOHANG) };
        if p > 0 {
            continue;
        }
        if p == 0 {
            return Ok(false);
        }
        ensure!(
            io::Error::last_os_error().raw_os_error() == Some(libc::ECHILD),
            "writer status unavailable"
        );
        return Ok(true);
    }
    #[cfg(target_os = "macos")]
    Ok(members(_leader)?.is_empty())
}

fn control(action: Control, pty: &mut Option<File>, stop: &mut bool) -> Result<()> {
    match action {
        Control::Stop => *stop = true,
        Control::Resize { size } => {
            let file = pty.as_ref().context("no terminal")?;
            let window = size.window()?;
            // SAFETY: the window structure is valid for the duration of the ioctl.
            if unsafe { libc::ioctl(file.as_raw_fd(), libc::TIOCSWINSZ, &window) } < 0 {
                return Err(io::Error::last_os_error().into());
            }
        }
        Control::Write { data } => {
            let file = pty.as_mut().context("no terminal")?;
            let bytes = STANDARD.decode(data)?;
            ensure!(bytes.len() <= 16384, "input too long");
            // A non-reading application cannot block stop or finalization.
            let mut fd = libc::pollfd {
                fd: file.as_raw_fd(),
                events: libc::POLLOUT,
                revents: 0,
            };
            // SAFETY: one initialized descriptor is polled synchronously.
            ensure!(unsafe { libc::poll(&mut fd, 1, 100) } > 0, "terminal busy");
            // SAFETY: change only the master descriptor. A short write is
            // explicitly ambiguous and callers must never retransmit input.
            let flags = unsafe { libc::fcntl(file.as_raw_fd(), libc::F_GETFL) };
            ensure!(
                flags >= 0
                    && unsafe {
                        libc::fcntl(file.as_raw_fd(), libc::F_SETFL, flags | libc::O_NONBLOCK)
                    } == 0,
                "terminal unavailable"
            );
            ensure!(file.write(&bytes)? == bytes.len(), "partial input");
        }
    }
    Ok(())
}

pub fn run() -> Result<()> {
    let launch: Launch = serde_json::from_reader(io::stdin().take(131072))?;
    let (exe, args) = launch.argv.split_first().context("missing program")?;
    ensure!(launch.cwd.is_absolute(), "invalid directory");
    let dir = File::options()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_DIRECTORY)
        .open(&launch.cwd)?;
    let stat = dir.metadata()?;
    ensure!(
        stat.dev().to_string() == launch.dev && stat.ino().to_string() == launch.ino,
        "directory replaced"
    );
    File::options()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open("started")?
        .sync_all()?;
    let folder = tempfile::Builder::new()
        .prefix("compute-")
        .tempdir_in("/tmp")?;
    let socket = folder.path().join("ctl");
    let listener = UnixListener::bind(&socket)?;
    listener.set_nonblocking(true)?;
    let mut state = State {
        id: launch.id,
        socket,
        frames: VecDeque::new(),
        stdout: 0,
        stderr: 0,
        exit: None,
    };
    let mut cmd = Command::new(exe);
    cmd.args(args);
    let mut pty = if let Some(size) = launch.size {
        Some(terminal(size, &mut cmd)?)
    } else {
        cmd.stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        None
    };
    let has_pty = pty.is_some();
    #[cfg(target_os = "linux")]
    // SAFETY: the supervisor owns only this job.
    ensure!(
        unsafe { libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) } == 0,
        "cannot track descendants"
    );
    // SAFETY: pre_exec uses only async-signal-safe operations. The directory
    // descriptor remains open across fork, pins cwd and closes on exec.
    unsafe {
        cmd.pre_exec(move || {
            if libc::fchdir(dir.as_raw_fd()) != 0
                || libc::setsid() < 0
                || (has_pty && libc::ioctl(0, libc::TIOCSCTTY as libc::c_ulong, 0) < 0)
            {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            state.append(
                if has_pty { "terminal" } else { "stderr" },
                format!("Cannot start program ({})\n", e.kind()).as_bytes(),
            );
            state.exit = Some(serde_json::json!({"kind":"exited","code":127}));
            return state.save();
        }
    };
    drop(cmd);
    let leader = i32::try_from(child.id())?;
    let (tx, rx) = mpsc::sync_channel(64);
    if let Some(file) = pty.as_ref() {
        pump(file.try_clone()?, "terminal", tx);
    } else {
        pump(child.stdout.take().context("stdout")?, "stdout", tx.clone());
        pump(child.stderr.take().context("stderr")?, "stderr", tx);
    }
    state.save()?;
    let mut status = None;
    let mut drained = false;
    let mut stop = false;
    let mut signaled = false;
    loop {
        if let Some(end) = launch.deadline
            && SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)?
                .as_millis()
                >= u128::from(end)
        {
            stop = true;
        }
        match listener.accept() {
            Ok((mut client, _)) => {
                client.set_read_timeout(Some(Duration::from_millis(200)))?;
                let result = serde_json::from_reader::<_, Control>((&mut client).take(32768))
                    .map_err(anyhow::Error::from)
                    .and_then(|a| control(a, &mut pty, &mut stop));
                let _ = client.write_all(if result.is_ok() { b"ok" } else { b"error" });
            }
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => (),
            Err(e) => return Err(e.into()),
        }
        if stop {
            stop_children(leader, status.is_some())?;
            signaled = true;
        }
        let mut dirty = false;
        for _ in 0..64 {
            match rx.try_recv() {
                Ok(frame) => {
                    let (stream, bytes) = frame?;
                    state.append(stream, &bytes);
                    dirty = true;
                }
                Err(mpsc::TryRecvError::Disconnected) => {
                    drained = true;
                    break;
                }
                Err(mpsc::TryRecvError::Empty) => break,
            }
        }
        if status.is_none() {
            status = child.try_wait()?;
        }
        if let Some(s) = status
            && drained
            && quiescent(leader)?
        {
            let code = s.code().unwrap_or_else(|| 128 + s.signal().unwrap_or(0));
            state.exit = Some(if signaled {
                serde_json::json!({"kind":"cancelled"})
            } else {
                serde_json::json!({"kind":"exited","code":code})
            });
            return state.save();
        }
        if dirty {
            state.save()?;
        } else {
            thread::sleep(Duration::from_millis(12));
        }
    }
}
