mod install;
mod tree;
use crate::files::*;
use anyhow::Context;
use anyhow::Result;
use anyhow::bail;
use anyhow::ensure;
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use rustix::fs::*;
use serde_json::Value;
use serde_json::json;
use sha2::Sha256;
use std::collections::BTreeMap;
use std::collections::BTreeSet;
use std::fs::File;
use std::io::Read;
use std::io::Write;
use std::time::Instant;
use tree::*;

fn progress() -> Result<()> {
    thread_local! {static LAST:std::cell::Cell<Instant>=std::cell::Cell::new(Instant::now());}
    LAST.with(|t| {
        if t.get().elapsed().as_secs() >= 10
            && std::env::args().nth(1).as_deref() == Some("replica")
        {
            let mut out = std::io::stdout().lock();
            out.write_all(&[0; 8])?;
            out.flush()?;
            t.set(Instant::now());
        }
        Ok(())
    })
}
fn checkout(name: &str) -> Result<()> {
    let id = name
        .strip_prefix("weave-work-")
        .context("invalid checkout")?;
    ensure!(
        id.len() == 36 && id.bytes().all(|c| matches!(c,b'0'..=b'9'|b'a'..=b'f'|b'-')),
        "invalid checkout"
    );
    Ok(())
}
fn string<'a>(op: &'a Value, k: &str) -> Result<&'a str> {
    op[k].as_str().context("expected string")
}
fn number(op: &Value, k: &str) -> Result<usize> {
    Ok(op[k].as_u64().context("expected integer")?.try_into()?)
}

struct Session {
    home: File,
    root: File,
    rules: Rules,
    name: String,
    install: bool,
    delta: bool,
    current: Scan,
    base: Tree,
    dirty: bool,
    missing: Vec<String>,
    position: usize,
    copies: Vec<(String, String)>,
    small: Vec<u8>,
    download: Option<(File, Sha256)>,
    changes: Vec<(&'static str, String)>,
    sources: BTreeMap<Entry, String>,
}
impl Session {
    fn open(op: &Value) -> Result<Self> {
        ensure!(
            op["kind"] == "open" && matches!(string(op, "mode")?, "install" | "capture"),
            "invalid session"
        );
        let name = string(op, "name")?;
        checkout(name)?;
        let home = File::open(".")?;
        let install = op["mode"] == "install";
        if install && status(&home, name)?.is_none() {
            mkdirat(&home, name, Mode::RWXU)?;
        }
        let root = dir(&home, name)?;
        let rules = serde_json::from_value(op["rules"].clone())?;
        let current = scan(&root, &rules)?;
        Ok(Self {
            home,
            root,
            rules,
            name: name.into(),
            install,
            delta: install && op["delta"] == 1,
            current,
            base: Tree::new(),
            dirty: false,
            missing: vec![],
            position: 0,
            copies: vec![],
            small: vec![],
            download: None,
            changes: vec![],
            sources: BTreeMap::new(),
        })
    }
    fn complete(&self) -> bool {
        self.small.is_empty() && self.download.is_none()
    }
    fn manifest(&mut self, op: &Value, overlay: bool) -> Result<()> {
        let mut seen = BTreeSet::new();
        for row in op["files"].as_array().context("missing manifest")? {
            let path = string(row, "path")?;
            validate(path, &self.rules)?;
            let e: Entry = serde_json::from_value(row.clone())?;
            ensure!(
                e.size <= MAX
                    && e.id.len() == 64
                    && e.id.bytes().all(|c| matches!(c,b'0'..=b'9'|b'a'..=b'f')),
                "invalid entry"
            );
            ensure!(seen.insert(path), "invalid manifest");
            let old = self.base.insert(path.into(), e);
            ensure!(
                (overlay || old.is_none()) && self.base.len() <= COUNT,
                "invalid manifest"
            );
        }
        Ok(())
    }
    fn diff(&mut self) -> usize {
        self.changes.clear();
        self.sources = self
            .base
            .iter()
            .map(|(p, e)| (e.clone(), p.clone()))
            .collect();
        for path in self.base.keys() {
            if !self.current.files.contains_key(path) {
                self.changes.push(("delete", path.clone()));
            }
        }
        for (p, e) in &self.current.files {
            let old = self.base.get(p);
            if old == Some(e) {
                continue;
            }
            let tag = if old.is_some_and(|x| x.id == e.id && x.size == e.size) {
                "chmod"
            } else if self.sources.contains_key(e) {
                "copy"
            } else if e.size > BLOCK as u64 {
                "parts"
            } else {
                "put"
            };
            self.changes.push((tag, p.clone()));
        }
        self.changes.len()
    }
    fn page(&self, offset: usize) -> Result<(Value, Vec<u8>)> {
        ensure!(offset < self.changes.len(), "invalid change cursor");
        let mut rows = Vec::new();
        let mut body = Vec::new();
        let mut parents = BTreeSet::from([""]);
        for &(kind, ref path) in self.changes.iter().skip(offset).take(128) {
            let mut row = json!({"path":path,"kind":kind});
            let mut paths = vec![path.as_str()];
            if kind == "copy" {
                let e = &self.current.files[path];
                let source = &self.sources[e];
                paths.push(source);
                row["source"] = json!(source);
                row["id"] = json!(e.id);
            }
            for mut p in paths {
                while let Some((dir, _)) = p.rsplit_once('/') {
                    if !parents.insert(dir) {
                        break;
                    }
                    p = dir;
                }
            }
            if parents.len() > 256 {
                break;
            }
            if !matches!(kind, "delete" | "copy") {
                let e = &self.current.files[path];
                row["executable"] = json!(e.executable);
                if kind != "chmod" {
                    row["size"] = json!(e.size);
                    row["id"] = json!(e.id);
                }
                if kind == "parts" && !rows.is_empty() {
                    break;
                }
                if kind == "put" {
                    if body.len() + e.size as usize > BLOCK {
                        break;
                    }
                    body.extend(range(&self.root, path, e, 0, e.size as usize)?);
                }
            }
            rows.push(row);
            if kind == "parts" {
                break;
            }
        }
        Ok((Value::Array(rows), body))
    }
    fn command(&mut self, op: &Value, data: &[u8]) -> Result<(Value, Vec<u8>)> {
        let kind = string(op, "kind")?;
        ensure!(kind == "write" || data.is_empty(), "unexpected body");
        let result = match kind {
            "manifest" if !self.dirty => {
                self.manifest(op, false)?;
                json!(true)
            }
            "load" if !self.dirty => {
                let loaded = self.load(string(op, "digest")?);
                let ok = loaded.is_ok();
                self.base = loaded.unwrap_or_default();
                json!(ok)
            }
            "overlay" if self.delta && !self.dirty && self.base.is_empty() => {
                ensure!(
                    op["previous"] == digest(&self.current.files)?,
                    "stale overlay"
                );
                self.base = self.current.files.clone();
                for p in op["remove"].as_array().context("missing removals")? {
                    self.base
                        .remove(p.as_str().context("invalid path")?)
                        .context("unknown removal")?;
                }
                self.manifest(op, true)?;
                ensure!(root(&self.base)? == op["root"], "invalid delta root");
                json!(digest(&self.base)?)
            }
            "prepare" if self.install && !self.dirty => {
                ensure!(op["digest"] == digest(&self.base)?, "invalid plan");
                self.prepare()?;
                json!(self.missing.len())
            }
            "needs" if self.dirty => {
                ensure!(number(op, "offset")? == self.position, "wrong offset");
                let limit = op["limit"].as_u64().unwrap_or(512) as usize;
                ensure!((1..=4096).contains(&limit), "invalid limit");
                let mut budget = 960 * 1024;
                let mut rows = vec![];
                for p in self.missing.iter().skip(self.position).take(limit) {
                    let cost = p.len() * 2 + 144;
                    if budget < cost {
                        break;
                    }
                    budget -= cost;
                    rows.push(self.base[p].row(p));
                }
                Value::Array(rows)
            }
            "resume" if self.dirty => json!(self.resume(op)?),
            "write" if self.dirty => {
                let mut remaining = data;
                for slice in op["slices"].as_array().context("missing slices")? {
                    let (path, at, n): (String, u64, usize) =
                        serde_json::from_value(slice.clone())?;
                    let (block, rest) = remaining.split_at_checked(n).context("short slice")?;
                    self.write(&path, at, block)?;
                    remaining = rest;
                }
                ensure!(remaining.is_empty(), "extra bytes");
                json!(true)
            }
            "seal" if self.install && self.complete() => self.seal(string(op, "digest")?)?,
            "remember" if self.dirty && self.complete() => {
                self.remember(&self.base)?;
                json!(true)
            }
            "diff" if !self.install => {
                ensure!(op["digest"] == digest(&self.base)?, "invalid base");
                json!(self.diff())
            }
            "changes" if !self.install => return self.page(number(op, "offset")?),
            "part" if !self.install => {
                let p = string(op, "path")?;
                let e = self.current.files.get(p).context("missing file")?;
                return Ok((
                    json!(true),
                    range(
                        &self.root,
                        p,
                        e,
                        number(op, "offset")? as u64,
                        number(op, "length")?,
                    )?,
                ));
            }
            "snapshot" if self.install && self.complete() => {
                info(&scan(&self.root, &self.rules)?.files)?
            }
            "confirm" if !self.install => {
                ensure!(
                    scan(&self.root, &self.rules)?.files == self.current.files,
                    "changed during capture"
                );
                info(&self.current.files)?
            }
            _ => bail!("invalid operation"),
        };
        Ok((result, vec![]))
    }
}

pub fn session() -> Result<()> {
    let mut input = std::io::stdin().lock();
    let mut out = std::io::stdout().lock();
    let mut state: Option<Session> = None;
    loop {
        let mut prefix = [0; 8];
        if input.read(&mut prefix[..1])? == 0 {
            break;
        }
        input.read_exact(&mut prefix[1..])?;
        let n = u32::from_be_bytes(prefix[..4].try_into()?) as usize;
        let size = u32::from_be_bytes(prefix[4..].try_into()?) as usize;
        ensure!((1..=1 << 20).contains(&n) && size <= BLOCK, "invalid frame");
        let mut header = vec![0; n];
        let mut body = vec![0; size];
        input.read_exact(&mut header)?;
        input.read_exact(&mut body)?;
        let op: Value = serde_json::from_slice(&header)?;
        let (result, bytes) = if let Some(s) = &mut state {
            s.command(&op, &body)?
        } else {
            ensure!(body.is_empty(), "unexpected body");
            let s = Session::open(&op)?;
            let mut v = info(&s.current.files)?;
            if s.delta {
                v["delta"] = json!(1)
            }
            state = Some(s);
            (v, vec![])
        };
        let payload = serde_json::to_vec(&result)?;
        ensure!(
            payload.len() <= 1 << 20 && bytes.len() <= BLOCK,
            "oversized response"
        );
        out.write_all(&(payload.len() as u32).to_be_bytes())?;
        out.write_all(&(bytes.len() as u32).to_be_bytes())?;
        out.write_all(&payload)?;
        out.write_all(&bytes)?;
        out.flush()?;
    }
    ensure!(state.is_some_and(|s| s.complete()), "incomplete replica");
    Ok(())
}

// Small, non-resumable checkout. The caller fixes cwd to /var/tmp or an
// isolated test directory. Never open an arbitrary absolute request path.
pub fn copy() -> Result<()> {
    let mut data = String::new();
    std::io::stdin()
        .take((2 << 20) + 1)
        .read_to_string(&mut data)?;
    ensure!(data.len() <= 2 << 20, "oversized request");
    type CopyRequest = (String, Rules, Option<Vec<(String, String, bool)>>);
    let (path, rules, files): CopyRequest = serde_json::from_slice(&STANDARD.decode(data.trim())?)?;
    let name = path.strip_prefix("/var/tmp/").context("invalid path")?;
    checkout(name)?;
    let home = File::open(".")?;
    if files.is_some() {
        mkdirat(&home, name, Mode::RWXU)?;
    }
    let d = dir(&home, name)?;
    if let Some(files) = files {
        let mut expected = Tree::new();
        let mut total = 0;
        ensure!(files.len() <= 64, "too many files");
        for (p, data, executable) in files {
            validate(&p, &rules)?;
            let b = STANDARD.decode(data)?;
            total += b.len();
            ensure!(total <= 1 << 20 && b.len() <= 262144, "size limit");
            let e = Entry {
                id: sha(&b),
                size: b.len() as u64,
                executable,
            };
            let (par, n) = parent(&d, &p, true)?;
            replace(
                &par,
                &n,
                &b,
                e.mode(),
                Publication::Checked(None),
                &mut false,
            )?;
            expected.insert(p, e);
        }
        ensure!(snapshot(&d, &rules)?.files == expected, "wrong checkout");
        println!("weave-installed");
    } else {
        let s = snapshot(&d, &rules)?;
        let mut rows = vec![];
        for (p, e) in &s.files {
            rows.push(json!([
                p,
                STANDARD.encode(range(&d, p, e, 0, e.size as usize)?),
                e.executable
            ]));
        }
        ensure!(snapshot(&d, &rules)?.files == s.files, "changed snapshot");
        println!("{}", Value::Array(rows));
    }
    Ok(())
}
