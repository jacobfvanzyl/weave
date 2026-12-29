// Traverse relative to pinned directory descriptors. Reject symlinks at
// every level and aliases before consuming or modifying any file data.
use anyhow::Result;
use anyhow::ensure;
use rustix::fs::*;
use rustix::io::Errno;
use serde::Deserialize;
use std::fs::File;
use std::io::Write;
use unicode_casefold::UnicodeCaseFold;
use unicode_normalization::UnicodeNormalization;

#[derive(Deserialize)]
pub struct Rules {
    names: Vec<String>,
    directories: Vec<String>,
    prefixes: Vec<String>,
    suffixes: Vec<String>,
}

impl Rules {
    pub fn hidden(&self, name: &str, dir: bool) -> bool {
        let key: String = name.nfd().case_fold().collect();
        self.names.contains(&key)
            || (dir && self.directories.contains(&key))
            || self.prefixes.iter().any(|s| key.starts_with(s))
            || self.suffixes.iter().any(|s| key.ends_with(s))
    }
}
pub fn safe(name: &str) -> bool {
    !matches!(name, "" | "." | "..")
        && name.len() <= 255
        && !name
            .chars()
            .any(|c| c.is_control() || matches!(c, '/' | '\\'))
}
pub fn kind(st: &Stat) -> FileType {
    FileType::from_raw_mode(st.st_mode)
}
pub fn stamp(st: &Stat) -> String {
    // Keep the exact tuple representation used by previously pinned approvals.
    let ns = |t: i128, n: i128| t * 1_000_000_000 + n;
    format!(
        "({}, {}, {}, {}, {}, {}, {})",
        st.st_dev,
        st.st_ino,
        st.st_mode,
        st.st_nlink,
        st.st_size,
        ns(st.st_mtime.into(), st.st_mtime_nsec.into()),
        ns(st.st_ctime.into(), st.st_ctime_nsec.into())
    )
}
pub fn status(d: &File, n: &str) -> Result<Option<Stat>> {
    match statat(d, n, AtFlags::SYMLINK_NOFOLLOW) {
        Ok(st) => Ok(Some(st)),
        Err(Errno::NOENT) => Ok(None),
        Err(e) => Err(e.into()),
    }
}
pub fn dir(d: &File, n: &str) -> Result<File> {
    Ok(openat(
        d,
        n,
        OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::RDONLY,
        Mode::empty(),
    )?
    .into())
}
pub fn parent(root: &File, path: &str, create: bool) -> Result<(File, String)> {
    let mut d = root.try_clone()?;
    let mut parts = path.split('/').peekable();
    while let Some(name) = parts.next() {
        ensure!(safe(name), "invalid component");
        if parts.peek().is_none() {
            return Ok((d, name.to_owned()));
        }
        if create {
            match mkdirat(&d, name, Mode::RWXU) {
                Ok(()) | Err(Errno::EXIST) => {}
                Err(e) => return Err(e.into()),
            }
        }
        d = dir(&d, name)?;
    }
    anyhow::bail!("missing file name")
}
pub fn names(d: &File) -> Result<Vec<String>> {
    let mut result = Vec::new();
    for item in Dir::read_from(d)? {
        let entry = item?;
        let n = entry.file_name().to_str()?;
        if !matches!(n, "." | "..") {
            result.push(n.to_owned())
        }
    }
    result.sort_unstable();
    Ok(result)
}
pub fn regular(s: &Stat) -> Result<()> {
    ensure!(
        kind(s) == FileType::RegularFile && s.st_nlink == 1,
        "Expected a regular file without links"
    );
    Ok(())
}
pub fn read(d: &File, n: &str) -> Result<(File, Stat)> {
    let st = statat(d, n, AtFlags::SYMLINK_NOFOLLOW)?;
    regular(&st)?;
    let f: File = openat(
        d,
        n,
        OFlags::RDONLY | OFlags::CLOEXEC | OFlags::NOFOLLOW | OFlags::NONBLOCK,
        Mode::empty(),
    )?
    .into();
    ensure!(stamp(&st) == stamp(&fstat(&f)?), "file changed");
    Ok((f, st))
}
// Replica data and its index are disposable and revalidated against the
// remote digest on every open. Never force a disk flush per cached file.
// User edits and writer-stop receipts must survive a successful response.
#[derive(PartialEq)]
pub enum Publication {
    Cache,
    Checked(Option<String>),
}

pub fn replace(
    d: &File,
    name: &str,
    bytes: &[u8],
    mode: Mode,
    check: Publication,
    published: &mut bool,
) -> Result<()> {
    let tmp = format!(".agent-{}", uuid::Uuid::new_v4().simple());
    let mut f: File = openat(
        d,
        tmp.as_str(),
        OFlags::CREATE | OFlags::EXCL | OFlags::CLOEXEC | OFlags::WRONLY,
        Mode::RUSR | Mode::WUSR,
    )?
    .into();
    let result = (|| -> Result<()> {
        f.write_all(bytes)?;
        fchmod(&f, mode)?;
        if let Publication::Checked(ref expected) = check {
            f.sync_all()?;
            ensure!(
                &status(d, name)?.as_ref().map(stamp) == expected,
                "Working tree changed"
            );
        }
        if check == Publication::Checked(None) {
            linkat(d, tmp.as_str(), d, name, AtFlags::empty())?;
            *published = true;
            unlinkat(d, tmp.as_str(), AtFlags::empty())?;
        } else {
            renameat(d, tmp.as_str(), d, name)?;
            *published = true;
        }
        if check != Publication::Cache {
            d.sync_all()?;
        }
        Ok(())
    })();
    if !*published {
        let _ = unlinkat(d, tmp.as_str(), AtFlags::empty());
    }
    result
}
