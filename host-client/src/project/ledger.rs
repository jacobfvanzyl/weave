//! Private, atomically replaced receipts. The service has no path to this
//! directory and no ability to name a local source on its own.
use std::fs;
use std::fs::File;
use std::io::Write as _;
use std::os::unix::fs::DirBuilderExt as _;
use std::os::unix::fs::MetadataExt as _;
use std::os::unix::fs::OpenOptionsExt as _;
use std::path::Path;
use std::path::PathBuf;

use anyhow::Context as _;
use anyhow::Result;
use anyhow::ensure;
use rustix::fs::FlockOperation;
use rustix::fs::OFlags;
use rustix::fs::flock;
use serde::Serialize;
use serde::de::DeserializeOwned;

pub fn directory(name: &str) -> Result<PathBuf> {
    let root = crate::paired::dir()?.join(name);
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&root)?;
    let m = root.symlink_metadata()?;
    ensure!(
        m.is_dir() && m.uid() == rustix::process::geteuid().as_raw() && m.mode() & 0o077 == 0,
        "Project state needs a private directory."
    );
    Ok(root)
}

pub fn lock(root: &Path, id: &str) -> Result<File> {
    acquire(root, id, FlockOperation::NonBlockingLockExclusive)
}

pub(super) fn wait_for_pause(root: &Path, id: &str) -> Result<File> {
    acquire(root, id, FlockOperation::LockExclusive)
}

fn acquire(root: &Path, id: &str, mode: FlockOperation) -> Result<File> {
    let file = File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(OFlags::NOFOLLOW.bits() as i32)
        .open(root.join(format!("{id}.lock")))?;
    flock(&file, mode).context("This transfer is already running.")?;
    Ok(file)
}

pub fn valid(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
}

pub fn read<T: DeserializeOwned>(path: &Path) -> Result<T> {
    let f = File::options()
        .read(true)
        .custom_flags(OFlags::NOFOLLOW.bits() as i32)
        .open(path)?;
    Ok(serde_json::from_reader(std::io::BufReader::new(f))?)
}

pub fn save(path: &Path, record: &impl Serialize) -> Result<()> {
    let root = path.parent().context("No state directory.")?;
    let mut tmp = tempfile::NamedTempFile::new_in(root)?;
    {
        let mut writer = std::io::BufWriter::new(tmp.as_file_mut());
        serde_json::to_writer(&mut writer, record)?;
        writer.flush()?;
    }
    tmp.as_file().sync_all()?;
    tmp.persist(path)?;
    File::open(root)?.sync_all()?;
    Ok(())
}
