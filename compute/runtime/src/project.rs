use crate::files::*;
use anyhow::Context;
use anyhow::Result;
use anyhow::bail;
use anyhow::ensure;
use rustix::fs::*;
use serde_json::Value;
use serde_json::json;
use sha2::Digest;
use sha2::Sha256;
use std::fs::File;
use std::io::BufRead;
use std::io::BufReader;
use std::io::Read;
use std::io::Seek;
use std::io::SeekFrom;
use std::io::Write;
use std::os::unix::process::CommandExt;
use std::process::Command;
use std::time::Instant;

const LIMIT: usize = 32768;
const CHANGED: &str =
    "Working tree changed. Inspect the current files before proposing another action.";
fn progress() {
    thread_local! {static LAST:std::cell::Cell<Instant>=std::cell::Cell::new(Instant::now());}
    LAST.with(|t| {
        if t.get().elapsed().as_secs() >= 1 {
            eprintln!(".");
            t.set(Instant::now());
        }
    });
}
fn revision(root: &File) -> Result<String> {
    fn walk(d: &File, h: &mut Sha256) -> Result<()> {
        for n in names(d)? {
            progress();
            let st = statat(d, n.as_str(), AtFlags::SYMLINK_NOFOLLOW)?;
            h.update(n.as_bytes());
            h.update([0]);
            h.update(stamp(&st));
            if kind(&st) == FileType::Directory {
                walk(&dir(d, &n)?, h)?;
            }
        }
        h.update([0]);
        Ok(())
    }
    let mut h = Sha256::new();
    walk(root, &mut h)?;
    Ok(hex::encode(h.finalize()))
}

fn valid(path: &str, rules: &Rules) -> Result<()> {
    ensure!(
        matches!(path, "" | ".") || path.split('/').all(|n| safe(n) && !rules.hidden(n, true)),
        "Unavailable path or input"
    );
    Ok(())
}
fn visit(
    d: &File,
    base: &str,
    rules: &Rules,
    cb: &mut impl FnMut(&File, &str, &str) -> Result<bool>,
) -> Result<bool> {
    let mut dirs = Vec::new();
    for n in names(d)? {
        progress();
        if !safe(&n) || rules.hidden(&n, true) {
            continue;
        }
        let Some(s) = status(d, &n)? else { continue };
        let path = format!("{base}{n}");
        if kind(&s) == FileType::Directory {
            dirs.push((n, path))
        } else if regular(&s).is_ok() && !cb(d, &n, &path)? {
            return Ok(false);
        }
    }
    for (n, p) in dirs {
        if !visit(&dir(d, &n)?, &format!("{p}/"), rules, cb)? {
            return Ok(false);
        }
    }
    Ok(true)
}
fn text(d: &File, name: &str, start: u64, limit: u64) -> Result<(String, u64)> {
    let (mut f, st) = read(d, name)?;
    f.seek(SeekFrom::Start(start))?;
    let mut bytes = Vec::new();
    f.take(limit).read_to_end(&mut bytes)?;
    ensure!(!bytes.contains(&0), "Expected UTF-8 text");
    let mut end = start + bytes.len() as u64;
    let size = st.st_size as u64;
    if end < size
        && let Err(e) = std::str::from_utf8(&bytes)
        && e.error_len().is_none()
        && e.valid_up_to() > 0
    {
        bytes.truncate(e.valid_up_to());
        end = start + bytes.len() as u64;
    }
    let mut value = String::from_utf8_lossy(&bytes).into_owned();
    if end < size {
        value.push_str(&format!("\n[continue at byte {end} of {size}]"));
    }
    Ok((value, size))
}
fn context(root: &File, focus: &str, rules: &Rules, all: bool) -> Result<Value> {
    valid(focus, rules)?;
    let mut guides = Vec::new();
    let mut skills = Vec::new();
    let mut left = 48000;
    let mut d = root.try_clone()?;
    let mut prefix = String::new();
    for n in std::iter::once("").chain(focus.split('/').filter(|s| !matches!(*s, "" | "."))) {
        if !n.is_empty() {
            d = dir(&d, n)?;
            prefix.push_str(n);
            prefix.push('/');
        }
        for guide in ["AGENTS.override.md", "AGENTS.md", "CLAUDE.md"] {
            if status(&d, guide)?.is_none() {
                continue;
            }
            let (f, st) = read(&d, guide)?;
            let mut data = Vec::new();
            f.take(left).read_to_end(&mut data)?;
            ensure!(!data.contains(&0), "Expected UTF-8 text");
            left -= data.len() as u64;
            guides.push(json!({"path":format!("{prefix}{guide}"),"text":String::from_utf8_lossy(&data),"truncated":data.len()!=st.st_size as usize}));
            break;
        }
        for base in [".agents", ".pi"] {
            let Ok(folder) = dir(&d, base).and_then(|x| dir(&x, "skills")) else {
                continue;
            };
            let _ = visit(
                &folder,
                &format!("{prefix}{base}/skills/"),
                rules,
                &mut |d, name, path| {
                    if name != "SKILL.md" {
                        return Ok(true);
                    }
                    let (body, _) = text(d, name, 0, u64::MAX)?;
                    let mut title = path.rsplit('/').nth(1).unwrap_or_default();
                    let mut desc = "";
                    for line in body.lines().skip(1) {
                        if line.trim() == "---" {
                            break;
                        }
                        let Some((k, v)) = line.split_once(':') else {
                            continue;
                        };
                        let v = v.trim().trim_matches('"').trim_matches('\'');
                        match k.trim() {
                            "name" if !v.is_empty() => title = v,
                            "description" => desc = v,
                            "disable-model-invocation" if v.eq_ignore_ascii_case("true") => {
                                return Ok(true);
                            }
                            _ => {}
                        }
                    }
                    skills.push(json!({"path":path,"name":title,"description":desc}));
                    Ok(true)
                },
            );
        }
    }
    let mut size = 0;
    let mut more = false;
    if !all {
        skills.retain(|s| {
            size += s.to_string().len();
            more |= size > LIMIT;
            !more
        });
    }
    Ok(json!({"skills":skills,"guides":guides,"moreSkills":more}))
}

struct Page {
    offset: usize,
    count: usize,
    size: usize,
    field: &'static str,
    rows: Vec<String>,
}
impl Page {
    fn new(args: &Value, field: &'static str) -> Self {
        Self {
            offset: args[field].as_u64().unwrap_or(0) as usize,
            count: 0,
            size: 0,
            field,
            rows: vec![],
        }
    }
    fn push(&mut self, row: String) -> bool {
        self.count += 1;
        if self.count <= self.offset {
            return true;
        }
        self.size += row.chars().count() + 1;
        if self.size > LIMIT && !self.rows.is_empty() {
            self.rows
                .push(format!("[continue with {} {}]", self.field, self.count - 1));
            return false;
        }
        self.rows.push(row);
        true
    }
}
fn search(d: &File, n: &str, path: &str, q: &str, page: &mut Page) -> Result<bool> {
    let (f, st) = read(d, n)?;
    let mut reader = BufReader::new(f);
    let mut line = String::new();
    // Validate the entire file before disclosing a matching prefix.
    loop {
        progress();
        line.clear();
        if reader.read_line(&mut line)? == 0 {
            break;
        }
        ensure!(!line.contains('\0'), "binary");
    }
    ensure!(stamp(&fstat(reader.get_ref())?) == stamp(&st), "{CHANGED}");
    reader.rewind()?;
    for (i, l) in reader.lines().enumerate() {
        progress();
        let l = l?;
        ensure!(!l.contains('\0'), "binary");
        if let Some(at) = l.find(q) {
            let chars = l[..at].chars().count();
            let snippet: String = l
                .chars()
                .skip(chars.saturating_sub(240))
                .take(chars.min(240) + 600)
                .collect();
            if !page.push(format!("{path}:{}: {snippet}", i + 1)) {
                return Ok(false);
            }
        }
    }
    Ok(true)
}
fn find(root: &File, path: &str, rules: &Rules, args: &Value) -> Result<String> {
    let mut page = Page::new(args, "offset");
    let q = args["query"].as_str().unwrap_or_default();
    let pattern = args["pattern"]
        .as_str()
        .map(glob::Pattern::new)
        .transpose()?;
    ensure!(pattern.is_some() || !q.is_empty(), "missing search");
    let mut cb = |d: &File, n: &str, p: &str| -> Result<bool> {
        if let Some(g) = &pattern {
            return Ok(!g.matches(p) || page.push(p.to_owned()));
        }
        Ok(search(d, n, p, q, &mut page).unwrap_or(true))
    };
    if matches!(path, "" | ".") {
        visit(root, "", rules, &mut cb)?;
    } else {
        let (d, n) = parent(root, path, false)?;
        let s = status(&d, &n)?.context("missing path")?;
        if kind(&s) == FileType::Directory {
            visit(&dir(&d, &n)?, &format!("{path}/"), rules, &mut cb)?;
        } else {
            regular(&s)?;
            cb(&d, &n, path)?;
        }
    }
    Ok(if page.rows.is_empty() {
        "No matches".into()
    } else {
        page.rows.join("\n")
    })
}

fn pages(before: &str, after: &str, mut suffix: usize) -> Result<()> {
    let a: Vec<_> = before.chars().collect();
    let b: Vec<_> = after.chars().collect();
    suffix -= suffix.min(LIMIT - (a.len().max(b.len()) - suffix) % LIMIT);
    let mut out = std::io::stdout().lock();
    let mut emit = |x: &[char], y: &[char]| -> Result<()> {
        let left = x.iter().collect::<String>();
        let right = y.iter().collect::<String>();
        writeln!(
            out,
            "{{\"before\":{},\"after\":{}}}",
            serde_json::to_string(&left)?,
            serde_json::to_string(&right)?
        )?;
        Ok(())
    };
    let (aa, tail) = a.split_at(a.len() - suffix);
    let bb = &b[..b.len() - suffix];
    for i in (0..aa.len().max(bb.len())).step_by(LIMIT) {
        emit(
            &aa[i.min(aa.len())..(i + LIMIT).min(aa.len())],
            &bb[i.min(bb.len())..(i + LIMIT).min(bb.len())],
        )?;
    }
    for p in tail.chunks(LIMIT) {
        emit(p, p)?
    }
    out.flush()?;
    Ok(())
}

fn edit(d: &File, n: &str, args: &Value, published: &mut bool) -> Result<Value> {
    let mut before = String::new();
    let st = status(d, n)?;
    if let Some(s) = &st {
        let (mut f, info) = read(d, n)?;
        ensure!(stamp(&info) == stamp(s), "{CHANGED}");
        f.read_to_string(&mut before)?;
        ensure!(
            before.len() == s.st_size as usize && !before.contains('\0'),
            "{CHANGED}"
        );
    }
    let value = args["text"].as_str().context("missing edit")?;
    let (after, start, suffix) = if let Some(old) = args["oldText"].as_str() {
        let at = before.find(old);
        ensure!(
            !old.is_empty() && at.is_some() && at == before.rfind(old),
            "Expected one exact match. Read the file again."
        );
        let at = at.context("missing match")?;
        (
            before.replacen(old, value, 1),
            before[..at].chars().count(),
            before[at + old.len()..].chars().count(),
        )
    } else {
        (value.to_owned(), 0, 0)
    };
    ensure!(!after.contains('\0'), "Expected UTF-8 text");
    let mut result = json!({"state":"succeeded","text":format!("Wrote {} bytes",after.len())});
    if before.len() + after.len() > 65536 {
        pages(&before, &after, suffix)?;
        result["pagedEdit"] = args["path"].clone();
        result["firstChange"] = json!(start / LIMIT);
    } else {
        result["edit"] = json!({"path":args["path"],"before":before,"after":after});
    }
    let mode = Mode::from_raw_mode(st.as_ref().map_or(0o600, |s| s.st_mode) & 0o777);
    replace(
        d,
        n,
        after.as_bytes(),
        mode,
        Publication::Checked(st.as_ref().map(stamp)),
        published,
    )?;
    Ok(result)
}
fn shell(command: &str) -> Result<Value> {
    ensure!(cfg!(target_os = "linux"), "unsupported shell");
    let mut child = Command::new("/bin/bash");
    child
        .args(["--noprofile", "--norc"])
        .stdin(std::process::Stdio::null());
    if command.len() >= 131072 {
        let path = std::env::temp_dir().join("command");
        File::create_new(&path)?.write_all(command.as_bytes())?;
        child.arg(path);
    } else {
        child.args(["-c", command]);
    }
    Err(child.exec().into())
}
fn execute(req: &Value, published: &mut bool) -> Result<Value> {
    let root = File::open(".")?;
    let st = fstat(&root)?;
    ensure!(
        std::env::current_dir()?.to_str() == req["root"].as_str()
            && req["identity"] == format!("{}:{}", st.st_dev, st.st_ino),
        "{CHANGED}"
    );
    dir(&root, ".git")?;
    crate::sandbox::restrict(None)?;
    let rules: Rules = serde_json::from_value(req["policy"].clone())?;
    let focus = req["focus"].as_str().unwrap_or("");
    let tool = req["tool"].as_str().context("missing tool")?;
    if tool == "pin" {
        return Ok(json!({"revisionId":revision(&root)?}));
    }
    if tool == "context" {
        return context(&root, focus, &rules, false);
    }
    ensure!(req["revisionId"] == revision(&root)?, "{CHANGED}");
    let a = &req["args"];
    if tool == "weave_shell" {
        return shell(a["command"].as_str().context("missing command")?);
    }
    let path = a["path"].as_str().unwrap_or(".");
    valid(path, &rules)?;
    let text = match tool {
        "weave_read" if a.get("skillsOffset").is_some() => {
            let mut page = Page::new(a, "skillsOffset");
            for item in context(&root, focus, &rules, true)?["skills"]
                .as_array()
                .context("skills")?
            {
                if !page.push(item.to_string()) {
                    break;
                }
            }
            if page.rows.is_empty() {
                "No more skills".into()
            } else {
                page.rows.join("\n")
            }
        }
        "weave_list" => {
            let d = if matches!(path, "" | ".") {
                root
            } else {
                parent(&root, &format!("{path}/_"), false)?.0
            };
            let mut page = Page::new(a, "offset");
            for n in names(&d)? {
                if safe(&n) && !rules.hidden(&n, true) && !page.push(n) {
                    break;
                }
            }
            page.rows.join("\n")
        }
        "weave_glob" | "weave_search" => find(&root, path, &rules, a)?,
        _ => {
            let (d, n) = parent(&root, path, false)?;
            match tool {
                "weave_read" => {
                    self::text(
                        &d,
                        &n,
                        a["offset"].as_u64().unwrap_or(0),
                        a["length"]
                            .as_u64()
                            .unwrap_or(LIMIT as u64)
                            .min(LIMIT as u64),
                    )?
                    .0
                }
                "weave_stat" => {
                    let s = status(&d, &n)?.context("missing file")?;
                    ensure!(kind(&s) != FileType::Symlink, "link");
                    let mut mode = if kind(&s) == FileType::Directory {
                        "d"
                    } else {
                        "-"
                    }
                    .to_owned();
                    for (i, ch) in "rwxrwxrwx".chars().enumerate() {
                        mode.push(if s.st_mode & (256 >> i) != 0 { ch } else { '-' })
                    }
                    format!("{mode} {} bytes", s.st_size)
                }
                "weave_edit" | "weave_patch" => return edit(&d, &n, a, published),
                _ => bail!("unknown operation"),
            }
        }
    };
    Ok(json!({"state":"succeeded","text":text}))
}
pub fn run() -> Result<()> {
    let req: Value = serde_json::from_reader(std::io::stdin().lock())?;
    let mut published = false;
    let result = match execute(&req, &mut published) {
        Ok(v) => v,
        Err(e) => {
            let message = if e.is::<std::io::Error>() || e.is::<rustix::io::Errno>() {
                "Project path or operation unavailable".to_owned()
            } else {
                e.to_string()
            };
            if req["tool"] == "weave_shell" {
                eprintln!("{message}");
                std::process::exit(126)
            }
            json!({"state":if published{"unknown"}else{"failed"},"text":message})
        }
    };
    println!("{result}");
    Ok(())
}
