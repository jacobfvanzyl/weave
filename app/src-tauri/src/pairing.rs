//! A cloud trial is a separate device, including on the Mac where the
//! normal pairing belongs to both the CLI and the app. The page chooses a
//! fixed slot, never a path or a key. No lookup falls through to another slot.

use std::fs;
use std::io;
use std::io::Write as _;
use std::path::Path;
use std::path::PathBuf;

use serde::Deserialize;
use tempfile::TempDir;
use weave_host_client::paired;
use weave_host_client::paired::Paired;
use weave_host_client::remote::DeviceKey;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Profile {
    Primary,
    Trial,
}

pub(crate) struct Pending {
    pub key: DeviceKey,
    // A failed offer drops only this private candidate directory.
    trial: Option<TempDir>,
}

fn trial_root() -> io::Result<PathBuf> {
    Ok(paired::dir()?.with_file_name("cloud-trial"))
}

fn directory(path: &Path) -> io::Result<bool> {
    match path.symlink_metadata() {
        Ok(meta) if meta.is_dir() => Ok(true),
        Ok(_) => Err(io::Error::other("Unexpected cloud trial directory")),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error),
    }
}

fn regular(path: &Path) -> io::Result<()> {
    if !path.symlink_metadata()?.is_file() {
        return Err(io::Error::other("Unexpected cloud trial file"));
    }
    Ok(())
}

impl Profile {
    pub(crate) fn load(self) -> io::Result<Option<Paired>> {
        match self {
            Self::Primary => paired::load(),
            Self::Trial => {
                let root = trial_root()?;
                let active = root.join("active");
                if !directory(&root)? || !directory(&active)? {
                    return Ok(None);
                }
                let path = active.join("dispatcher.json");
                regular(&path)?;
                let record = serde_json::from_slice(&fs::read(path)?)?;
                Ok(Some(record))
            }
        }
    }

    pub(crate) fn key(self) -> io::Result<DeviceKey> {
        match self {
            Self::Primary => paired::key(),
            Self::Trial => {
                let path = trial_root()?.join("active/key.json");
                regular(&path)?;
                DeviceKey::read(&path)
                    .map_err(io::Error::other)?
                    .ok_or_else(|| io::Error::other("The cloud trial key is missing"))
            }
        }
    }

    pub(crate) fn begin(self) -> io::Result<Pending> {
        match self {
            Self::Primary => Ok(Pending {
                key: paired::new_key()?,
                trial: None,
            }),
            Self::Trial => {
                let root = trial_root()?;
                if !directory(&root)? {
                    let mut builder = fs::DirBuilder::new();
                    #[cfg(unix)]
                    {
                        use std::os::unix::fs::DirBuilderExt as _;
                        builder.mode(0o700);
                    }
                    builder.recursive(true).create(&root)?;
                }
                if directory(&root.join("active"))? {
                    return Err(io::Error::other(
                        "Forget the existing trial pairing before pairing again",
                    ));
                }
                let trial = tempfile::Builder::new().prefix("pair-").tempdir_in(&root)?;
                let key = DeviceKey::kept(&trial.path().join("key.json"), true)
                    .map_err(io::Error::other)?;
                Ok(Pending {
                    key,
                    trial: Some(trial),
                })
            }
        }
    }

    pub(crate) fn forget(self) -> io::Result<()> {
        match self {
            Self::Primary => paired::forget().map(|_| ()),
            Self::Trial => {
                let root = trial_root()?;
                let active = root.join("active");
                if directory(&root)? && directory(&active)? {
                    // First make the pair unreachable as a unit, then erase it.
                    let old = tempfile::Builder::new()
                        .prefix("forget-")
                        .tempdir_in(root)?;
                    fs::rename(&active, old.path().join("old"))?;
                    old.close()?;
                }
                Ok(())
            }
        }
    }
}

impl Pending {
    pub(crate) fn commit(self, pairing: &Paired) -> io::Result<()> {
        let Some(trial) = self.trial else {
            return paired::save(pairing);
        };
        let mut options = fs::OpenOptions::new();
        options.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt as _;
            options.mode(0o600);
        }
        let mut file = options.open(trial.path().join("dispatcher.json"))?;
        file.write_all(&serde_json::to_vec(pairing)?)?;
        file.sync_all()?;
        fs::File::open(trial.path())?.sync_all()?;
        let root = trial_root()?;
        // Publish the device and its key in one rename. Another completed
        // trial is a nonempty directory, so a late reply cannot replace it.
        fs::rename(trial.path(), root.join("active"))?;
        let _ = trial.keep();
        fs::File::open(root)?.sync_all()
    }
}
