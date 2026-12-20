//! Record only incoming untracked outputs, ahead of the engine installing
//! them. Append a page at a time so a checkout with many new files doesn't
//! rewrite its whole manifest on each page. The parent holds the checkout
//! lock, including through recovery of a partially written last page.
use std::collections::BTreeSet;
use std::fs::File;
use std::io::BufRead as _;
use std::io::BufReader;
use std::io::Write as _;
use std::os::unix::fs::OpenOptionsExt as _;
use std::path::Path;

use anyhow::Context as _;
use anyhow::Result;
use rustix::fs::OFlags;
use serde_json::Value;
use serde_json::json;

use crate::project::folder::Entry;
use crate::project::folder::worktree::Files;

pub(super) struct Downloads {
    pub expected: Files,
    file: File,
}

impl Downloads {
    pub fn open(path: &Path) -> Result<Self> {
        let file = File::options()
            .read(true)
            .append(true)
            .create(true)
            .mode(0o600)
            .custom_flags(OFlags::NOFOLLOW.bits() as i32)
            .open(path)?;
        let mut reader = BufReader::new(&file);
        let mut expected = Files::new();
        let mut good = 0;
        let mut line = Vec::new();
        loop {
            line.clear();
            let n = reader.read_until(b'\n', &mut line)?;
            if n == 0 {
                break;
            }
            if line.last() != Some(&b'\n') {
                // An incomplete page was never released to the child.
                file.set_len(good)?;
                break;
            }
            for entry in serde_json::from_slice::<Vec<Entry>>(&line)? {
                expected.insert(entry.path.clone(), entry);
            }
            good += n as u64;
        }
        if good == 0 {
            File::open(path.parent().context("No download state directory.")?)?.sync_all()?;
        }
        Ok(Self { expected, file })
    }

    pub fn record(&mut self, reply: &Value, selected: &BTreeSet<String>) -> Result<()> {
        let mut page = Vec::new();
        for item in reply.as_array().context("Invalid download page.")? {
            let path = item["path"].as_str().context("Missing file path.")?;
            if item["offset"] != 0 || selected.contains(path) {
                continue;
            }
            let entry: Entry = serde_json::from_value(json!({
                "path":path,"id":item["id"],"size":item["size"],"executable":item["executable"]
            }))?;
            page.push(entry);
        }
        if !page.is_empty() {
            let mut bytes = serde_json::to_vec(&page)?;
            bytes.push(b'\n');
            self.file.write_all(&bytes)?;
            self.file.sync_all()?;
        }
        Ok(())
    }

    pub fn clear(&self) -> Result<()> {
        if !self.expected.is_empty() {
            self.file.set_len(0)?;
            self.file.sync_all()?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_complete_untracked_pages_are_recovered() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("incoming");
        let mut log = Downloads::open(&path)?;
        let entry = |path: &str, offset: u64| json!({"path":path,"offset":offset,"id":"a".repeat(64),"size":9,"executable":false,"data":"unused"});
        log.record(
            &json!([entry("new", 0), entry("tracked", 0), entry("other", 3)]),
            &BTreeSet::from(["tracked".into()]),
        )?;
        log.file.write_all(b"[{\"path\":")?;
        drop(log);
        let mut log = Downloads::open(&path)?;
        assert_eq!(log.expected.keys().collect::<Vec<_>>(), ["new"]);
        log.record(&json!([entry("two", 0)]), &BTreeSet::new())?;
        drop(log);
        let log = Downloads::open(&path)?;
        assert_eq!(log.expected.len(), 2);
        log.clear()?;
        assert!(Downloads::open(&path)?.expected.is_empty());
        Ok(())
    }
}
