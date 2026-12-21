//! A read-only selection of regular files. The working copy is never
//! stashed, checked out or cleaned. Never follow a link between review
//! and the final read of an approved chunk.
use std::collections::BTreeSet;
use std::fs::File;
use std::io::Read as _;
use std::os::unix::fs::MetadataExt as _;
use std::path::Component;
use std::path::Path;
use std::path::PathBuf;
use std::process::Command;
use std::sync::Arc;
use std::sync::mpsc::sync_channel;
use std::thread;

use anyhow::Context as _;
use anyhow::Result;
use anyhow::bail;
use anyhow::ensure;
use rustix::fs::AtFlags;
use rustix::fs::Dir;
use rustix::fs::FileType;
use rustix::fs::Mode;
use rustix::fs::OFlags;
use rustix::fs::openat;
use rustix::fs::statat;
use serde::Deserialize;
use serde::Serialize;
use sha2::Digest as _;
use sha2::Sha256;
use unicode_normalization::UnicodeNormalization as _;

use super::Entry;
use super::hash;
use crate::project::progress::LocalReads;
use crate::project::sync::Selection;

pub const BLOCK: usize = 4 << 20;
pub const FILE_LIMIT: u64 = 256 << 20;
pub const TOTAL_LIMIT: u64 = 32 << 30;
pub const FILES_LIMIT: usize = 131_072;
const OPEN: OFlags = OFlags::RDONLY
    .union(OFlags::CLOEXEC)
    .union(OFlags::NOFOLLOW)
    .union(OFlags::NONBLOCK);

#[derive(Serialize, Deserialize, PartialEq, Eq)]
pub struct Rules {
    names: Vec<String>,
    prefixes: Vec<String>,
    suffixes: Vec<String>,
    directories: Vec<String>,
    #[serde(default)]
    pub paths: BTreeSet<String>,
}
pub fn rules() -> Result<Rules> {
    Ok(serde_json::from_str(include_str!(
        "../../../../pandofs/paths.json"
    ))?)
}

pub fn fold(value: &str) -> String {
    if value.is_ascii() {
        return value.to_ascii_lowercase();
    }
    let mut result = String::with_capacity(value.len());
    for c in value.nfd().flat_map(char::to_lowercase) {
        match c {
            'ß' | 'ſ' | '\u{fb00}'..='\u{fb06}' => {
                result.extend(c.to_uppercase().flat_map(char::to_lowercase))
            }
            _ => result.push(c),
        }
    }
    result
}

impl Rules {
    pub(in crate::project) fn allows_file(&self, path: &str) -> bool {
        let mut components = path.split('/').peekable();
        while let Some(part) = components.next() {
            if self.skip(part, components.peek().is_some()) {
                return false;
            }
        }
        true
    }

    fn skip(&self, name: &str, directory: bool) -> bool {
        let name = fold(name);
        self.names.contains(&name)
            || self.prefixes.iter().any(|p| name.starts_with(p))
            || self.suffixes.iter().any(|p| name.ends_with(p))
            || (directory && self.directories.contains(&name))
    }
}

pub fn validate_path(relative: &str) -> Result<()> {
    ensure!(
        !relative.is_empty()
            && relative.len() <= 512
            && relative.split('/').count() <= 64
            && !relative.chars().any(char::is_control)
            && !relative.contains('\\')
            && relative.split('/').all(|s| !s.is_empty()
                && s.len() <= 255
                && s != "."
                && s != ".."
                && !(s.as_bytes()[0].is_ascii_alphabetic() && s.as_bytes().get(1) == Some(&b':'))),
        "An entry has an unsupported name or path. Rename it before importing."
    );
    Ok(())
}

fn directory(dir: &File, name: &str) -> Result<File> {
    Ok(openat(dir, name, OPEN | OFlags::DIRECTORY, Mode::empty())?.into())
}

pub fn root_file(root: &Path) -> Result<File> {
    ensure!(
        root.is_absolute() && root.parent().is_some(),
        "Choose a project directory."
    );
    let mut dir = File::open("/")?;
    for c in root.components() {
        match c {
            Component::RootDir => (),
            Component::Normal(s) => {
                dir = directory(&dir, s.to_str().context("Non-UTF-8 folder.")?)?
            }
            _ => bail!("Invalid folder."),
        }
    }
    Ok(dir)
}

pub fn canonical(root: &Path) -> Result<PathBuf> {
    ensure!(
        root.symlink_metadata()?.is_dir(),
        "Choose a real folder, without a symlink."
    );
    let path = root.canonicalize()?;
    ensure!(path.parent().is_some(), "Choose a project folder.");
    // Never include Weave's own identity and private transfer receipts.
    let state = crate::paired::dir()?;
    let state = state.canonicalize().unwrap_or(state);
    ensure!(
        !path.starts_with(&state) && !state.starts_with(&path),
        "Choose a folder outside Weave's private device state."
    );
    let rules = rules()?;
    for name in path.components().filter_map(|c| match c {
        Component::Normal(s) => s.to_str(),
        _ => None,
    }) {
        ensure!(
            !rules.skip(name, false),
            "Choose a folder outside private paths."
        );
    }
    Ok(path)
}

fn file(dir: &File, name: &str) -> Result<File> {
    let f: File = openat(dir, name, OPEN, Mode::empty())?.into();
    let m = f.metadata()?;
    ensure!(
        m.is_file() && m.nlink() == 1 && m.len() <= FILE_LIMIT,
        "Select regular files up to 256 MiB without links."
    );
    Ok(f)
}

pub fn reopen(root: &Path, entry: &Entry) -> Result<File> {
    validate_path(&entry.path)?;
    let mut dir = root_file(root)?;
    let mut parts = entry.path.split('/').peekable();
    while let Some(part) = parts.next() {
        if parts.peek().is_none() {
            let f = file(&dir, part)?;
            let m = f.metadata()?;
            ensure!(
                m.len() == entry.size && (m.mode() & 0o111 != 0) == entry.executable,
                "File changed after preview."
            );
            return Ok(f);
        }
        dir = directory(&dir, part)?;
    }
    bail!("Invalid source.")
}

struct Index {
    tracked: BTreeSet<String>,
    extra: BTreeSet<String>,
    commit: Option<String>,
}

// Recheck the index between transfers without hashing the entire tree.
// PandoFS verifies working bytes and executable bits during reconciliation.
pub(super) fn worktree_paths(root: &Path) -> Result<(BTreeSet<String>, BTreeSet<String>)> {
    // The supervisor checks branch, commit and the full index separately.
    // Include stages and untracked paths in one NUL-delimited listing so
    // a path is never classified using two different views of the index.
    let metadata = root.join(".git").symlink_metadata()?;
    ensure!(
        metadata.is_file() || metadata.is_dir(),
        "Select a complete Git worktree."
    );
    let list = git(
        root,
        &[
            "ls-files",
            "--cached",
            "--others",
            "--exclude-standard",
            "--stage",
            "-t",
            "-z",
        ],
    )?;
    ensure!(
        list.status.success() && list.stdout.len() <= 128 << 20,
        "Unable to inspect this Git worktree."
    );
    let mut tracked = BTreeSet::new();
    let mut extra = BTreeSet::new();
    for row in std::str::from_utf8(&list.stdout)?.split_terminator('\0') {
        if let Some(path) = row.strip_prefix("? ") {
            extra.insert(path.to_owned());
        } else {
            let (stage, path) = row.split_once('\t').context("Invalid Git index entry.")?;
            ensure!(
                stage.starts_with("H ") && stage.ends_with(" 0") && !stage.starts_with("H 160000 "),
                "Resolve unmerged Git entries and remove skip-worktree entries or submodules before sync."
            );
            tracked.insert(path.to_owned());
        }
    }
    Ok((tracked, extra))
}

pub(in crate::project) fn git_command(root: &Path) -> Command {
    let mut command = Command::new("/usr/bin/git");
    command
        .current_dir(root)
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_NO_LAZY_FETCH", "1")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_ALLOW_PROTOCOL", "")
        .args([
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "core.untrackedCache=false",
        ]);
    command
}
fn git(root: &Path, args: &[&str]) -> Result<std::process::Output> {
    git_command(root)
        .args(args)
        .output()
        .context("Local Git is needed to inspect this checkout.")
}

fn index(root: &Path) -> Result<Option<Index>> {
    if root.join(".git").is_symlink() {
        bail!("Linked Git metadata is unsupported.");
    }
    if !root.join(".git").try_exists()? {
        ensure!(
            root.parent()
                .is_none_or(|p| !p.ancestors().any(|dir| dir.join(".git").exists())),
            "Select the Git root to review tracked and untracked files separately."
        );
        return Ok(None);
    }
    let list = |flags: &[&str]| -> Result<BTreeSet<String>> {
        let result = git(root, flags)?;
        ensure!(
            result.status.success() && result.stdout.len() <= 128 << 20,
            "Unable to read the local Git index."
        );
        Ok(std::str::from_utf8(&result.stdout)?
            .split('\0')
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .collect())
    };
    let tracked = list(&["ls-files", "--cached", "-z"])?;
    ensure!(
        list(&["ls-files", "--unmerged", "-z"])?.is_empty(),
        "Resolve unmerged Git entries before import."
    );
    let extra = list(&["ls-files", "--others", "--exclude-standard", "-z"])?;
    let head = git(root, &["rev-parse", "--verify", "HEAD"])?;
    let commit = if head.status.success() {
        let s = std::str::from_utf8(&head.stdout)?.trim();
        ensure!(
            matches!(s.len(), 40 | 64) && s.bytes().all(|b| b.is_ascii_hexdigit()),
            "Invalid Git revision."
        );
        Some(s.to_owned())
    } else {
        None
    };
    Ok(Some(Index {
        tracked,
        extra,
        commit,
    }))
}

#[derive(Serialize, Deserialize)]
pub struct Local {
    #[serde(flatten)]
    pub entry: Entry,
    pub parts: Vec<String>,
}
#[derive(Serialize)]
pub struct Scan {
    #[serde(skip)]
    pub(super) reads: LocalReads,
    pub files: Vec<Local>,
    pub ignored: Vec<String>,
    pub untracked: Vec<String>,
    pub missing: Vec<String>,
    pub git: bool,
    pub head: Option<String>,
    pub bytes: u64,
    pub identity: (u64, u64),
}

// Enumerate and apply the selection policy in order. Only selected files
// enter the bounded read queues. A queued name is relative to an already
// open parent, never a path to resolve again from the root.
struct Selected {
    dir: Arc<File>,
    name: String,
    path: String,
    size: u64,
    inode: u64,
}
impl Selected {
    fn read(self, page: &mut Vec<u8>) -> Result<Local> {
        let mut source = file(&self.dir, &self.name)?;
        let meta = source.metadata()?;
        ensure!(
            meta.ino() == self.inode && meta.len() == self.size,
            "Source changed before reading."
        );
        let mut sum = Sha256::new();
        let mut parts = Vec::new();
        let mut left = self.size as usize;
        while left != 0 {
            let n = left.min(BLOCK);
            if page.len() < n {
                page.resize(n, 0);
            }
            let data = &mut page[..n];
            source.read_exact(data)?;
            left -= n;
            sum.update(&*data);
            if self.size > BLOCK as u64 {
                parts.push(hash(&*data));
            }
        }
        let after = source.metadata()?;
        ensure!(
            source.read(&mut [0])? == 0
                && meta.modified()? == after.modified()?
                && after.len() == self.size
                && after.nlink() == 1
                && after.mode() == meta.mode(),
            "Source changed while scanning."
        );
        Ok(Local {
            entry: Entry {
                path: self.path,
                id: format!("{:x}", sum.finalize()),
                size: self.size,
                executable: meta.mode() & 0o111 != 0,
            },
            parts,
        })
    }
}

struct Scanner {
    index: Option<Index>,
    rules: Rules,
    dirs: BTreeSet<String>,
    seen: BTreeSet<String>,
    include: bool,
    selected: usize,
    scan: Scan,
}

impl Scanner {
    fn visit(
        &mut self,
        dir: Arc<File>,
        prefix: &str,
        select: &mut impl FnMut(usize, Selected) -> Result<()>,
    ) -> Result<()> {
        let mut names = Vec::new();
        for raw in Dir::read_from(&*dir)? {
            let raw = raw?;
            let name = raw.file_name().to_str()?;
            if !matches!(name, "." | "..") {
                names.push(name.to_owned());
            }
        }
        ensure!(
            prefix.is_empty() || !names.iter().any(|n| fold(n) == ".git"),
            "Select nested Git checkouts separately to preserve their ignored files."
        );
        names.sort();
        for name in names {
            let path = format!("{prefix}{name}");
            let st = statat(&*dir, name.as_str(), AtFlags::SYMLINK_NOFOLLOW)?;
            let kind = FileType::from_raw_mode(st.st_mode);
            let folder = kind == FileType::Directory;
            if self.rules.skip(&name, folder) {
                self.scan.ignored.push(path);
                continue;
            }
            if let Some(git) = &self.index {
                if folder {
                    ensure!(
                        !git.tracked.contains(&path),
                        "A submodule needs its own Project."
                    );
                    if !self.dirs.contains(&path) {
                        self.scan.ignored.push(path);
                        continue;
                    }
                } else if !git.tracked.contains(&path) {
                    if !git.extra.contains(&path) {
                        self.scan.ignored.push(path);
                        continue;
                    }
                    self.scan.untracked.push(path.clone());
                    if !self.include {
                        continue;
                    }
                }
            }
            validate_path(&path)?;
            ensure!(
                self.seen.insert(fold(&path)),
                "Two selected paths have equivalent names."
            );
            if folder {
                self.visit(
                    Arc::new(directory(&dir, &name)?),
                    &format!("{path}/"),
                    select,
                )?;
                continue;
            }
            ensure!(
                kind == FileType::RegularFile && st.st_nlink == 1,
                "Unsupported file or link at {path:?}. Remove it from the selection."
            );
            self.selected += 1;
            let size = u64::try_from(st.st_size)?;
            ensure!(
                size <= FILE_LIMIT,
                "Select regular files up to 256 MiB without links."
            );
            self.scan.bytes += size;
            ensure!(
                self.selected <= FILES_LIMIT && self.scan.bytes <= TOTAL_LIMIT,
                "Working Tree capacity exceeded."
            );
            select(
                self.selected,
                Selected {
                    dir: dir.clone(),
                    name,
                    path,
                    size,
                    inode: st.st_ino,
                },
            )?;
        }
        Ok(())
    }
}

// Counts are never used as a file list or as input to a publication.
pub(super) fn run_counts(root: &Path) -> Result<(usize, usize, usize)> {
    let s = visit(root, false, |_, _| Ok(()))?;
    ensure!(s.scan.git, "Choose the root of a Git worktree.");
    Ok((s.selected, s.scan.untracked.len(), s.scan.ignored.len()))
}

fn visit(
    root: &Path,
    include: bool,
    mut select: impl FnMut(usize, Selected) -> Result<()>,
) -> Result<Scanner> {
    let dir = root_file(root)?;
    let meta = dir.metadata()?;
    let index = index(root)?;
    let mut dirs = BTreeSet::new();
    if let Some(git) = &index {
        for name in git.tracked.iter().chain(&git.extra) {
            let mut path = name.as_str();
            while let Some((parent, _)) = path.rsplit_once('/') {
                if !dirs.insert(parent.to_owned()) {
                    break;
                }
                path = parent;
            }
        }
    }
    let head = index.as_ref().and_then(|git| git.commit.clone());
    let git = index.is_some();
    let mut scanner = Scanner {
        rules: rules()?,
        dirs,
        index,
        seen: BTreeSet::new(),
        include,
        selected: 0,
        scan: Scan {
            reads: LocalReads::default(),
            git,
            head,
            identity: (meta.dev(), meta.ino()),
            files: vec![],
            ignored: vec![],
            untracked: vec![],
            missing: vec![],
            bytes: 0,
        },
    };
    scanner.visit(Arc::new(dir), "", &mut select)?;
    Ok(scanner)
}

pub fn scan(root: &Path, include: bool) -> Result<Scan> {
    let scanner = thread::scope(|scope| -> Result<Scanner> {
        // At most four active reads with four queued files each. Dropping
        // the senders also releases readers on a failed directory scan.
        let width = thread::available_parallelism()
            .map_or(1, usize::from)
            .min(4);
        let mut workers = vec![];
        let mut readers = vec![];
        for _ in 0..width {
            let (tx, rx) = sync_channel::<Selected>(4);
            workers.push(thread::Builder::new().spawn_scoped(scope, move || {
                let mut buffer = vec![];
                rx.into_iter()
                    .map(|job| job.read(&mut buffer))
                    .collect::<Result<Vec<_>>>()
            })?);
            readers.push(tx);
        }
        let scanned = visit(root, include, |index, selected| {
            readers[index % readers.len()]
                .send(selected)
                .map_err(|_| anyhow::anyhow!("A file reader stopped."))
        });
        drop(readers);
        let mut files = vec![];
        for worker in workers {
            files.extend(
                worker
                    .join()
                    .map_err(|_| anyhow::anyhow!("File reader failed."))??,
            );
        }
        let mut scanner = scanned?;
        ensure!(
            files.len() == scanner.selected,
            "Incomplete file selection."
        );
        scanner.scan.reads = LocalReads {
            scans: 1,
            hashed_files: files.len() as u64,
            hashed_bytes: scanner.scan.bytes,
            ..Default::default()
        };
        scanner.scan.files = files;
        Ok(scanner)
    })?;
    Ok(finish(scanner))
}

// Enumerate with the exact same Git, exclusion, link and size checks used
// by the standalone reader. PandoFS may accelerate content checks only.
pub(super) fn worktree(root: &Path, binding: &str) -> Result<Scan> {
    let Some(selection) = Selection::available(binding)? else {
        return scan(root, false);
    };
    let mut paths = Vec::new();
    let mut scanner = visit(root, false, |_, selected| {
        paths.push(selected.path);
        Ok(())
    })?;
    ensure!(scanner.scan.git, "Choose the root of a Git worktree.");
    paths.sort_unstable();
    let (files, reads) = selection.capture(root, binding, &paths, scanner.scan.bytes)?;
    scanner.scan.files = files;
    scanner.scan.reads = reads;
    Ok(finish(scanner))
}

fn finish(scanner: Scanner) -> Scan {
    let mut scan = scanner.scan;
    scan.files.sort_by(|a, b| a.entry.path.cmp(&b.entry.path));
    if let Some(git) = scanner.index {
        let included: BTreeSet<_> = scan.files.iter().map(|f| f.entry.path.as_str()).collect();
        let skipped: BTreeSet<_> = scan.ignored.iter().map(String::as_str).collect();
        scan.missing = git
            .tracked
            .into_iter()
            .filter(|p| {
                !included.contains(p.as_str())
                    && !Path::new(p)
                        .ancestors()
                        .filter_map(Path::to_str)
                        .any(|q| skipped.contains(q))
            })
            .collect();
    }
    scan
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::symlink;

    #[test]
    fn selection_includes_tracked_ignored_names_and_excludes_private_extras() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let root = tmp.path().canonicalize()?;
        ensure!(git(&root, &["init", "-q"])?.status.success());
        fs::write(root.join(".gitignore"), "*.bin\n")?;
        for name in ["selected.bin", "private.bin", "? extra\tfile", "tracked"] {
            fs::write(root.join(name), b"")?;
        }
        ensure!(
            git(&root, &["add", "-f", "--", "selected.bin", "tracked"])?
                .status
                .success()
        );
        let selected = worktree_paths(&root)?;
        let old = index(&root)?.context("Missing Git index")?;
        assert_eq!(selected, (old.tracked, old.extra));
        ensure!(
            git(&root, &["update-index", "--skip-worktree", "tracked"])?
                .status
                .success()
        );
        assert!(worktree_paths(&root).is_err());
        Ok(())
    }

    #[test]
    fn a_queued_read_rejects_replacement_links_and_changed_identity() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let directory = tmp.path().canonicalize()?;
        let root = directory.as_path();
        let path = root.join("input");
        let old = root.join("old");
        fs::write(&path, b"old")?;
        let original = path.metadata()?;
        let queued = || -> Result<Selected> {
            Ok(Selected {
                dir: Arc::new(root_file(root)?),
                name: "input".into(),
                path: "input".into(),
                size: original.len(),
                inode: original.ino(),
            })
        };
        let mut page = vec![];
        let selected = queued()?;
        fs::rename(&path, &old)?;
        fs::write(&path, b"new")?;
        assert!(selected.read(&mut page).is_err());
        fs::remove_file(&path)?;
        symlink(&old, &path)?;
        assert!(queued()?.read(&mut page).is_err());
        fs::remove_file(&path)?;
        fs::hard_link(&old, &path)?;
        assert!(queued()?.read(&mut page).is_err());
        Ok(())
    }

    #[test]
    fn bounded_reads_keep_order_parts_and_private_files_out() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let directory = tmp.path().canonicalize()?;
        let root = directory.as_path();
        fs::write(root.join(".env"), "excluded")?;
        for i in (0..40).rev() {
            let body = vec![i; usize::from(i) * 2];
            fs::write(root.join(format!("item-{i:02}")), body)?;
        }
        let split = vec![7; BLOCK + 1];
        fs::write(root.join("split"), &split)?;
        let s = scan(root, true)?;
        assert_eq!(s.files.len(), 41);
        assert_eq!(s.ignored, vec![".env"]);
        for i in 0..40u8 {
            let entry = &s.files[usize::from(i)].entry;
            assert_eq!(entry.path, format!("item-{i:02}"));
            assert_eq!(entry.id, hash(vec![i; usize::from(i) * 2]));
        }
        assert_eq!(s.files[40].entry.id, hash(&split));
        assert_eq!(
            s.files[40].parts,
            vec![hash(&split[..BLOCK]), hash(&split[BLOCK..])]
        );
        Ok(())
    }
}
