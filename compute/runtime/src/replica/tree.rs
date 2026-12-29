// Compatibility with the hosted replica protocol. The flat index authenticates
// resumable pages. A delta additionally needs the PFS1 directory root.
use crate::files::*;
use anyhow::Context;
use anyhow::Result;
use anyhow::ensure;
use rustix::fs::*;
use serde::Deserialize;
use serde_json::Value;
use serde_json::json;
use sha2::Digest;
use sha2::Sha256;
use std::collections::BTreeMap;
use std::collections::BTreeSet;
use std::fs::File;
use std::io::Read;
use std::io::Seek;
use std::io::SeekFrom;

pub const BLOCK: usize = 4 << 20;
pub const MAX: u64 = 256 << 20;
pub const COUNT: usize = 131072;
pub const TOTAL: u64 = 32 << 30;
pub type Tree = BTreeMap<String, Entry>;
#[derive(Clone, Debug, Eq, PartialEq, Ord, PartialOrd, Deserialize)]
pub struct Entry {
    pub id: String,
    pub size: u64,
    pub executable: bool,
}
impl Entry {
    pub fn row(&self, path: &str) -> Value {
        json!({"path":path,"id":self.id,"size":self.size,"executable":self.executable})
    }
    pub fn mode(&self) -> Mode {
        if self.executable {
            Mode::RWXU
        } else {
            Mode::RUSR | Mode::WUSR
        }
    }
}
pub fn validate(path: &str, rules: &Rules) -> Result<()> {
    ensure!(
        path.len() <= 512 && path.split('/').count() <= 64,
        "invalid path"
    );
    let mut parts = path.split('/').peekable();
    while let Some(n) = parts.next() {
        ensure!(
            safe(n)
                && !(n.as_bytes()[0].is_ascii_alphabetic() && n.as_bytes().get(1) == Some(&b':'))
                && !rules.hidden(n, parts.peek().is_some()),
            "invalid selection"
        );
    }
    Ok(())
}
pub fn index(tree: &Tree) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    for (path, e) in tree {
        serde_json::to_writer(&mut bytes, &(path, &e.id, e.size, e.executable))?;
        bytes.push(b'\n');
    }
    Ok(bytes)
}
pub fn sha(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}
pub fn digest(tree: &Tree) -> Result<String> {
    Ok(sha(&index(tree)?))
}
pub fn root(tree: &Tree) -> Result<String> {
    #[derive(Default)]
    struct Folder<'a>(BTreeMap<&'a str, Node<'a>>);
    enum Node<'a> {
        Folder(Folder<'a>),
        File(&'a Entry),
    }
    fn encode(f: &Folder) -> Result<[u8; 32]> {
        let mut h = Sha256::new();
        h.update(b"PFS1\x02");
        h.update((f.0.len() as u32).to_be_bytes());
        for (name, node) in &f.0 {
            h.update((name.len() as u16).to_be_bytes());
            h.update(name.as_bytes());
            match node {
                Node::Folder(child) => {
                    h.update([3]);
                    h.update(encode(child)?);
                }
                Node::File(e) => {
                    h.update([if e.executable { 2 } else { 1 }]);
                    h.update(hex::decode(&e.id)?);
                    h.update(e.size.to_be_bytes());
                }
            }
        }
        Ok(h.finalize().into())
    }
    let mut folder = Folder::default();
    for (path, entry) in tree {
        let mut dest = &mut folder;
        let mut parts = path.split('/');
        let name = parts.next_back().context("invalid name")?;
        for part in parts {
            let Node::Folder(child) = dest
                .0
                .entry(part)
                .or_insert_with(|| Node::Folder(Folder::default()))
            else {
                anyhow::bail!("path collision")
            };
            dest = child;
        }
        ensure!(
            dest.0.insert(name, Node::File(entry)).is_none(),
            "duplicate file"
        );
    }
    Ok(hex::encode(encode(&folder)?))
}
pub fn info(tree: &Tree) -> Result<Value> {
    Ok(
        json!({"files":tree.len(),"bytes":tree.values().map(|e|e.size).sum::<u64>(),"digest":digest(tree)?}),
    )
}
#[derive(Default)]
pub struct Scan {
    pub files: Tree,
    pub folders: Vec<String>,
    pub omitted: BTreeSet<String>,
    pub bytes: u64,
}
pub fn scan(root: &File, rules: &Rules) -> Result<Scan> {
    bounded_scan(root, rules, COUNT, MAX, TOTAL)
}
pub fn snapshot(root: &File, rules: &Rules) -> Result<Scan> {
    bounded_scan(root, rules, 64, 262144, 1 << 20)
}
fn bounded_scan(root: &File, rules: &Rules, files: usize, max: u64, total: u64) -> Result<Scan> {
    struct Limits {
        files: usize,
        max: u64,
        total: u64,
    }
    fn visit(d: &File, base: &str, rules: &Rules, out: &mut Scan, limits: &Limits) -> Result<()> {
        let start = stamp(&fstat(d)?);
        for n in names(d)? {
            super::progress()?;
            let path = format!("{base}{n}");
            let s = statat(d, n.as_str(), AtFlags::SYMLINK_NOFOLLOW)?;
            let folder = kind(&s) == FileType::Directory;
            ensure!(safe(&n), "invalid name");
            if rules.hidden(&n, folder) {
                out.omitted.insert(path);
                continue;
            }
            validate(&path, rules)?;
            if folder {
                visit(&dir(d, &n)?, &format!("{path}/"), rules, out, limits)?;
                out.folders.push(path);
            } else {
                regular(&s)?;
                let size = s.st_size as u64;
                ensure!(
                    size <= limits.max && out.files.len() < limits.files,
                    "file limit"
                );
                out.bytes += size;
                ensure!(out.bytes <= limits.total, "tree limit");
                let (mut f, before) = read(d, &n)?;
                let mut h = Sha256::new();
                ensure!(
                    stamp(&s) == stamp(&before)
                        && std::io::copy(&mut (&mut f).take(size + 1), &mut h)? == size,
                    "content changed"
                );
                ensure!(
                    stamp(&s) == stamp(&fstat(&f)?)
                        && stamp(&s) == stamp(&statat(d, n.as_str(), AtFlags::SYMLINK_NOFOLLOW)?),
                    "file changed"
                );
                out.files.insert(
                    path,
                    Entry {
                        id: hex::encode(h.finalize()),
                        size,
                        executable: s.st_mode & 0o111 != 0,
                    },
                );
            }
            ensure!(
                out.files.len() + out.folders.len() <= 2 * limits.files,
                "entry limit"
            );
        }
        ensure!(start == stamp(&fstat(d)?), "directory changed");
        Ok(())
    }
    let mut s = Scan::default();
    visit(
        &dir(root, ".")?,
        "",
        rules,
        &mut s,
        &Limits { files, max, total },
    )?;
    Ok(s)
}
pub fn range(root: &File, path: &str, e: &Entry, offset: u64, length: usize) -> Result<Vec<u8>> {
    ensure!(
        length <= BLOCK && offset <= e.size && length as u64 <= e.size - offset,
        "invalid range"
    );
    let (d, n) = parent(root, path, false)?;
    let (mut f, s) = read(&d, &n)?;
    ensure!(s.st_size as u64 == e.size, "changed size");
    f.seek(SeekFrom::Start(offset))?;
    let mut bytes = vec![0; length];
    f.read_exact(&mut bytes)?;
    ensure!(
        stamp(&s) == stamp(&fstat(&f)?) && (length as u64 != e.size || sha(&bytes) == e.id),
        "changed range"
    );
    Ok(bytes)
}
