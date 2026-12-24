//! PFS1 snapshots in private, immutable local storage. This implements only
//! Store, so capturing a version cannot publish refs or contact a service.
use std::collections::HashSet;
use std::fs;
use std::fs::File;
use std::io;
use std::io::Read;
use std::os::unix::fs::DirBuilderExt;
use std::path::Path;
use std::path::PathBuf;

use anyhow::Context;
use anyhow::Result;
use anyhow::ensure;
use caseless::Caseless;
use pandofs::format::DirectoryId;
use pandofs::format::ObjectId;
use pandofs::replica::LocalPaths;
use pandofs::store::Store;
use pandofs::store::Upload;
use tempfile::NamedTempFile;
use unicode_normalization::UnicodeNormalization;

use crate::git;

pub(crate) struct Objects<'a>(pub &'a Path);

impl Objects<'_> {
    fn path(&self, id: ObjectId) -> PathBuf {
        let name = match id {
            ObjectId::Blob(id) => format!("b-{id}"),
            ObjectId::Directory(id) => format!("d-{id}"),
        };
        self.0.join(name)
    }
}

impl Store for Objects<'_> {
    fn probe(&self, id: ObjectId) -> Result<bool> {
        Ok(self.path(id).try_exists()?)
    }

    fn read(&self, id: ObjectId) -> Result<Box<dyn Read>> {
        Ok(Box::new(File::open(self.path(id))?))
    }

    fn create(&self, mut upload: Upload<'_>) -> Result<bool> {
        let mut tmp = NamedTempFile::new_in(self.0)?;
        let size = io::copy(upload.reader(), &mut tmp)?;
        ensure!(size == upload.size(), "short PandoFS object");
        tmp.as_file().sync_all()?;
        tmp.persist_noclobber(self.path(upload.id()))?;
        Ok(true)
    }
}

// preview accepts exact exclusions. Prune private directories before walking
// them and check the policy again before accepting the verified import.
struct Selection {
    policy: LocalPaths,
    git_paths: Option<HashSet<PathBuf>>,
}

impl Selection {
    fn excluded(&self, path: &Path, directory: bool) -> Result<bool> {
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .context("non-UTF-8 name")?;
        let key: String = name.nfd().default_case_fold().nfd().collect();
        let p = &self.policy;
        Ok(p.names.contains(&key)
            || p.prefixes.iter().any(|s| key.starts_with(s))
            || p.suffixes.iter().any(|s| key.ends_with(s))
            || directory && p.directories.contains(&key)
            || self
                .git_paths
                .as_ref()
                .is_some_and(|files| !files.contains(path)))
    }

    fn walk(&self, root: &Path, dir: &Path, skip: &mut Vec<String>) -> Result<()> {
        ensure!(dir.components().count() <= 128, "tree too deep");
        for entry in fs::read_dir(root.join(dir))? {
            let entry = entry?;
            let path = dir.join(entry.file_name());
            let directory = entry.file_type()?.is_dir();
            if self.excluded(&path, directory)? {
                skip.push(path.to_str().context("non-UTF-8 path")?.to_owned());
            } else if directory {
                ensure!(
                    !root.join(&path).join(".git").try_exists()?,
                    "nested Git checkout at {}",
                    path.display()
                );
                self.walk(root, &path, skip)?;
            }
        }
        Ok(())
    }
}

fn exclusions(path: &Path, git: bool) -> Result<Vec<String>> {
    let selection = Selection {
        policy: serde_json::from_str(include_str!("../../pandofs/paths.json"))?,
        git_paths: git.then(|| git::files(path)).transpose()?,
    };
    let mut skip = Vec::new();
    selection.walk(path, Path::new(""), &mut skip)?;
    skip.sort();
    Ok(skip)
}

pub(crate) fn capture(home: &Path, path: &Path, git: bool) -> Result<DirectoryId> {
    let skip = exclusions(path, git)?;
    let plan = pandofs::preview(path, &skip)?;
    ensure!(
        skip == exclusions(path, git)?,
        "file selection changed during preview"
    );
    let objects = home.join("objects");
    fs::DirBuilder::new()
        .mode(0o700)
        .recursive(true)
        .create(&objects)?;
    ensure!(
        objects.symlink_metadata()?.is_dir(),
        "unsafe object directory"
    );
    pandofs::import(path, &plan, &Objects(&objects))?;
    File::open(objects)?.sync_all()?;
    Ok(plan.snapshot.root)
}
