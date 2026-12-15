//! Keep ZIP handling independent of document interpretation. Read members
//! only into memory and never use an archive path as a filesystem path.
use std::collections::BTreeMap;
use std::collections::BTreeSet;
use std::fmt;
use std::io::Cursor;
use std::io::Read as _;
use std::io::Write as _;
use std::marker::PhantomData;

use anyhow::Context as _;
use anyhow::Result;
use anyhow::ensure;
use serde::Deserialize;
use serde::Deserializer;
use serde::de::Error as _;
use serde::de::MapAccess;
use serde::de::Visitor;
use sha2::Digest as _;
use sha2::Sha256;
use zip::ZipArchive;
use zip::ZipWriter;
use zip::write::SimpleFileOptions;

use crate::Manifest;

pub(super) const LIMIT: usize = 64 * 1024 * 1024;
const MAX_FILES: usize = 1024;
const MANIFEST: &str = "document.json";

fn digest(data: &[u8]) -> String {
    format!("{:x}", Sha256::digest(data))
}

pub(super) struct Writer {
    zip: ZipWriter<Cursor<Vec<u8>>>,
    remaining: usize,
    digests: BTreeMap<String, String>,
}

impl Writer {
    pub fn new() -> Self {
        Self {
            zip: ZipWriter::new(Cursor::new(Vec::new())),
            remaining: LIMIT,
            digests: BTreeMap::new(),
        }
    }

    pub fn add(&mut self, name: &str, data: &[u8]) -> Result<()> {
        ensure!(
            self.digests.len() < MAX_FILES - 1
                && self.digests.insert(name.to_owned(), digest(data)).is_none(),
            "too many or duplicate entries"
        );
        self.write(name, data)
    }

    fn write(&mut self, name: &str, data: &[u8]) -> Result<()> {
        self.remaining = self
            .remaining
            .checked_sub(data.len())
            .context("note too large")?;
        self.zip.start_file(name, SimpleFileOptions::default())?;
        self.zip.write_all(data)?;
        Ok(())
    }

    pub fn finish(mut self, mut manifest: Manifest) -> Result<Vec<u8>> {
        manifest.sha256 = std::mem::take(&mut self.digests);
        self.write(MANIFEST, &serde_json::to_vec(&manifest)?)?;
        let bytes = self.zip.finish()?.into_inner();
        ensure!(bytes.len() <= LIMIT, "package too large");
        Ok(bytes)
    }
}

pub(super) struct Members(BTreeMap<String, Vec<u8>>);
impl Members {
    pub fn take(&mut self, path: &str) -> Result<Vec<u8>> {
        self.0.remove(path).context("missing or reused member")
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

pub(super) fn read(bytes: &[u8]) -> Result<(Manifest, Members)> {
    ensure!(
        bytes.len() <= LIMIT && bytes.starts_with(b"PK\x03\x04"),
        "unsupported file or too large"
    );
    let mut zip = ZipArchive::new(Cursor::new(bytes))?;
    ensure!(
        zip.len() <= MAX_FILES && !zip.has_duplicate_names(),
        "too many or duplicate entries"
    );
    zip.validate_header_consistency()?;
    ensure!(!zip.has_overlapping_entries()?, "overlapping entries");
    let mut remaining = LIMIT;
    let mut files = Members(BTreeMap::new());
    let mut names = BTreeSet::new();
    for i in 0..zip.len() {
        let file = zip.by_index(i)?;
        let name = std::str::from_utf8(file.name_raw())?.to_owned();
        ensure!(
            file.is_file()
                && !file.is_symlink()
                && name.len() <= 256
                && name.split('/').all(|part| !part.is_empty()
                    && !part.ends_with('.')
                    && part
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.')))
                && names.insert(name.to_ascii_lowercase()),
            "invalid member"
        );
        let size = file.size();
        ensure!(size <= remaining as u64, "note too large");
        let mut data = Vec::new();
        file.take(size + 1).read_to_end(&mut data)?;
        ensure!(data.len() as u64 == size, "member length mismatch");
        remaining -= data.len();
        files.0.insert(name, data);
    }
    let manifest: Manifest = serde_json::from_slice(&files.take(MANIFEST)?)?;
    ensure!(
        manifest.kind == "coppermind.document" && manifest.version == 3,
        "unsupported document"
    );
    ensure!(
        manifest.sha256.len() == files.0.len(),
        "unexpected member count"
    );
    for (path, data) in &files.0 {
        ensure!(
            manifest.sha256.get(path) == Some(&digest(data)),
            "member digest mismatch"
        );
    }
    Ok((manifest, files))
}

// serde's ordinary map visitor keeps the last occurrence of a repeated key.
// A duplicate ID could silently discard an entire cell on save.
pub(super) fn unique_map<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    deserializer: D,
) -> Result<BTreeMap<String, T>, D::Error> {
    struct Unique<T>(PhantomData<T>);
    impl<'de, T: Deserialize<'de>> Visitor<'de> for Unique<T> {
        type Value = BTreeMap<String, T>;
        fn expecting(&self, fmt: &mut fmt::Formatter<'_>) -> fmt::Result {
            fmt.write_str("an object with unique keys")
        }
        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
            let mut entries = BTreeMap::new();
            while let Some((key, value)) = map.next_entry()? {
                if entries.insert(key, value).is_some() {
                    return Err(A::Error::custom("duplicate key"));
                }
            }
            Ok(entries)
        }
    }
    deserializer.deserialize_map(Unique(PhantomData))
}
