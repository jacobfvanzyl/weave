//! One private, device-local library. An edit commits the ordered Page and
//! its new drawings together. A .cpr is a replaceable checkpoint of an exact
//! revision. Recovery always starts from SQLite, even if packaging was killed.
use std::collections::HashMap;
use std::collections::HashSet;
use std::fs;
use std::path::PathBuf;
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use rusqlite::Connection;
use rusqlite::OptionalExtension as _;
use rusqlite::TransactionBehavior;
use rusqlite::params;
use serde::Deserialize;
use serde::Serialize;
use weave_coppermind::Cell;
use weave_coppermind::Content;
use weave_coppermind::Ink;
use weave_coppermind::Note;
use weave_coppermind::Paper;

pub type Result<T> = std::result::Result<T, &'static str>;
pub const FAILED: &str = "Couldn’t access notes on this device";
const INVALID: &str = "Couldn’t read this note";
const CHANGED: &str = "This note changed. Its newer edits are still on this device.";
const LIMIT: usize = 64 * 1024 * 1024;

#[derive(Clone)]
pub struct Library(pub PathBuf);

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Page {
    pub id: String,
    pub revision: i64,
    pub title: String,
    pub cells: Vec<Row>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Row {
    pub id: String,
    // Markdown for text, a caption for ink.
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ink: Option<String>,
}

#[derive(Serialize)]
pub struct Title {
    id: String,
    title: String,
    updated: i64,
}

#[derive(Serialize)]
pub struct Recent {
    id: String,
    title: String,
    excerpt: String,
    updated: i64,
    thumbnail: Option<String>,
}

#[derive(Serialize)]
pub struct Loaded {
    pub page: Page,
    // Only PencilKit receives editable data. Other readers get PNGs.
    pub images: HashMap<String, String>,
}

#[derive(Deserialize)]
#[cfg(any(target_os = "ios", test))]
pub struct Render {
    pub png: String,
    pub thumbnail: String,
    pub bounds: [f64; 4],
    pub scale: f64,
}

fn valid(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

fn sql(_: rusqlite::Error) -> &'static str {
    FAILED
}

fn asset_ids(page: &Page) -> impl Iterator<Item = &String> {
    page.cells.iter().filter_map(|row| row.ink.as_ref())
}

impl Page {
    fn validate(&self) -> Result<()> {
        let mut seen = HashSet::new();
        if !valid(&self.id)
            || self.revision < 0
            || self.revision >= 9_007_199_254_740_991
            || self
                .cells
                .iter()
                .any(|c| !valid(&c.id) || !seen.insert(c.id.to_ascii_lowercase()))
            || asset_ids(self).any(|id| !valid(id))
        {
            return Err(INVALID);
        }
        Ok(())
    }

    fn blank(&self) -> bool {
        self.title.trim().is_empty()
            && self
                .cells
                .iter()
                .all(|c| c.ink.is_none() && c.text.trim().is_empty())
    }
}

impl Library {
    fn db(&self) -> Result<Connection> {
        fs::create_dir_all(&self.0).map_err(|_| FAILED)?;
        let db = Connection::open(self.0.join("library.sqlite3")).map_err(sql)?;
        db.busy_timeout(Duration::from_secs(5)).map_err(sql)?;
        db.execute_batch(
            "
            PRAGMA journal_mode=WAL;
            PRAGMA synchronous=FULL;
            CREATE TABLE IF NOT EXISTS notes(
                id TEXT PRIMARY KEY, revision INTEGER NOT NULL, page TEXT NOT NULL,
                title TEXT NOT NULL, excerpt TEXT NOT NULL, updated INTEGER NOT NULL,
                cover TEXT, packaged INTEGER NOT NULL DEFAULT 0);
            CREATE TABLE IF NOT EXISTS ink(
                note TEXT NOT NULL, key TEXT NOT NULL, drawing BLOB NOT NULL,
                png BLOB, thumbnail BLOB, bounds TEXT, scale REAL, PRIMARY KEY(note,key));
            -- The common ancestor is independent of local checkpoints. A
            -- never-synced note has no base. Only a Dispatcher ack can change it.
            CREATE TABLE IF NOT EXISTS merge_bases(
                note TEXT PRIMARY KEY, remote_revision TEXT NOT NULL, package BLOB NOT NULL);
        ",
        )
        .map_err(sql)?;
        Ok(db)
    }

    // Home and search must never load Recent previews, including the
    // first line of untitled notes. Only opening a result reads its Page.
    pub fn titles(&self) -> Result<Vec<Title>> {
        let db = self.db()?;
        let mut statement = db
            .prepare("SELECT id,title,updated FROM notes ORDER BY updated DESC,id")
            .map_err(sql)?;
        let rows = statement
            .query_map([], |r| {
                Ok(Title {
                    id: r.get(0)?,
                    title: r.get(1)?,
                    updated: r.get(2)?,
                })
            })
            .map_err(sql)?;
        rows.collect::<rusqlite::Result<_>>().map_err(sql)
    }

    pub fn recent(&self) -> Result<Vec<Recent>> {
        let db = self.db()?;
        let mut statement = db
            .prepare(
                "SELECT id,title,excerpt,updated,thumbnail
            FROM notes LEFT JOIN ink ON note=id AND key=cover ORDER BY updated DESC,id",
            )
            .map_err(sql)?;
        let rows = statement
            .query_map([], |r| {
                Ok(Recent {
                    id: r.get(0)?,
                    title: r.get(1)?,
                    excerpt: r.get(2)?,
                    updated: r.get(3)?,
                    thumbnail: r.get::<_, Option<Vec<u8>>>(4)?.map(|t| STANDARD.encode(t)),
                })
            })
            .map_err(sql)?;
        rows.collect::<rusqlite::Result<_>>().map_err(sql)
    }

    fn page(db: &Connection, id: &str) -> Result<Page> {
        let body: String = db
            .query_row("SELECT page FROM notes WHERE id=?1", [id], |r| r.get(0))
            .map_err(sql)?;
        let page: Page = serde_json::from_str(&body).map_err(|_| INVALID)?;
        page.validate()?;
        if page.id != id {
            return Err(INVALID);
        }
        Ok(page)
    }

    pub fn load(&self, id: &str, native: bool) -> Result<Loaded> {
        let mut db = self.db()?;
        let tx = db.transaction().map_err(sql)?;
        let page = Self::page(&tx, id)?;
        let mut images = HashMap::new();
        for key in asset_ids(&page) {
            if !images.contains_key(key) {
                let bytes: Vec<u8> = tx
                    .query_row(
                        "SELECT CASE WHEN ?3 THEN drawing ELSE png END
                    FROM ink WHERE note=?1 AND key=?2",
                        params![id, key, native],
                        |r| r.get(0),
                    )
                    .map_err(sql)?;
                images.insert(key.clone(), STANDARD.encode(bytes));
            }
        }
        Ok(Loaded { page, images })
    }

    // Drawing keys are immutable. Duplicating a cell can initially share
    // its bytes. Editing either copy supplies a fresh key.
    pub fn save(
        &self,
        mut page: Page,
        drawings: HashMap<String, String>,
        importing: bool,
    ) -> Result<i64> {
        page.validate()?;
        if page.revision == 0 && page.blank() {
            return Ok(0);
        }
        let mut db = self.db()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(sql)?;
        let current: Option<i64> = tx
            .query_row("SELECT revision FROM notes WHERE id=?1", [&page.id], |r| {
                r.get(0)
            })
            .optional()
            .map_err(sql)?;
        if importing && let Some(revision) = current {
            return Ok(revision);
        }
        if current.unwrap_or_default() != page.revision {
            return Err(CHANGED);
        }
        page.revision += 1;
        let keys: HashSet<_> = asset_ids(&page).collect();
        for (key, data) in drawings {
            if !keys.contains(&key) {
                return Err(INVALID);
            }
            let bytes = STANDARD.decode(data).map_err(|_| INVALID)?;
            if bytes.is_empty() || bytes.len() > LIMIT {
                return Err(INVALID);
            }
            tx.execute(
                "INSERT INTO ink(note,key,drawing) VALUES (?1,?2,?3)",
                params![page.id, key, bytes],
            )
            .map_err(sql)?;
        }
        let mut old = tx
            .prepare("SELECT key FROM ink WHERE note=?1")
            .map_err(sql)?;
        let known = old
            .query_map([&page.id], |r| r.get::<_, String>(0))
            .map_err(sql)?
            .collect::<rusqlite::Result<HashSet<_>>>()
            .map_err(sql)?;
        drop(old);
        if keys.iter().any(|key| !known.contains(*key)) {
            return Err(INVALID);
        }
        for key in known {
            if !keys.contains(&key) {
                tx.execute(
                    "DELETE FROM ink WHERE note=?1 AND key=?2",
                    params![page.id, key],
                )
                .map_err(sql)?;
            }
        }
        let body = serde_json::to_string(&page).map_err(|_| INVALID)?;
        if body.len() > LIMIT {
            return Err("This note is too large to save");
        }
        let excerpt = page
            .cells
            .iter()
            .map(|c| c.text.trim())
            .find(|s| !s.is_empty())
            .unwrap_or_default()
            .chars()
            .take(180)
            .collect::<String>();
        tx.execute("INSERT INTO notes(id,revision,page,title,excerpt,updated,cover)
            VALUES (?1,?2,?3,?4,?5,CAST(unixepoch('subsec')*1000 AS INTEGER),?6)
            ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,page=excluded.page,
            title=excluded.title,excerpt=excluded.excerpt,updated=excluded.updated,cover=excluded.cover",
            params![page.id,page.revision,body,page.title,excerpt,asset_ids(&page).next()]).map_err(sql)?;
        tx.commit().map_err(sql)?;
        Ok(page.revision)
    }

    // A late render can only fill its own immutable drawing. Missing renders
    // after interruption are rebuilt from the original PencilKit bytes.
    #[cfg(any(target_os = "ios", test))]
    pub fn render(&self, id: &str, key: &str, render: Render) -> Result<()> {
        let png = STANDARD.decode(render.png).map_err(|_| INVALID)?;
        let thumb = STANDARD.decode(render.thumbnail).map_err(|_| INVALID)?;
        let bounds = serde_json::to_string(&render.bounds).map_err(|_| INVALID)?;
        self.db()?
            .execute(
                "UPDATE ink SET png=?3,thumbnail=?4,bounds=?5,scale=?6
            WHERE note=?1 AND key=?2 AND png IS NULL",
                params![id, key, png, thumb, bounds, render.scale],
            )
            .map_err(sql)?;
        Ok(())
    }

    fn snapshot(&self, id: &str, revision: i64) -> Result<Note> {
        let mut db = self.db()?;
        let tx = db.transaction().map_err(sql)?;
        let page = Self::page(&tx, id)?;
        if page.revision != revision {
            return Err(CHANGED);
        }
        let mut cells = Vec::new();
        for row in page.cells {
            let content = if let Some(key) = row.ink {
                let (drawing, png, bounds, scale): (Vec<u8>, Vec<u8>, String, f64) = tx
                    .query_row(
                        "SELECT drawing,png,bounds,scale FROM ink WHERE note=?1 AND key=?2",
                        params![id, key],
                        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                    )
                    .map_err(|_| "Drawing preview isn't ready")?;
                Content::Ink(Ink {
                    drawing,
                    png,
                    bounds: serde_json::from_str(&bounds).map_err(|_| INVALID)?,
                    scale,
                    caption: row.text,
                    paper: Paper {
                        style: "plain".into(),
                        color: "#FFFFFF".into(),
                    },
                })
            } else {
                Content::Text(row.text)
            };
            cells.push(Cell {
                id: row.id,
                title: String::new(),
                content,
            });
        }
        Ok(Note {
            id: page.id,
            title: page.title,
            cells,
        })
    }

    // Encode outside the transaction. An edit during compression must be
    // durable immediately and cannot be marked packaged by an older writer.
    pub fn checkpoint(&self, id: &str, revision: i64) -> Result<Vec<u8>> {
        let bytes = self
            .snapshot(id, revision)?
            .encode()
            .map_err(|_| "Couldn’t package this note. Check its size and drawings.")?;
        self.publish(id, revision, &bytes)?;
        Ok(bytes)
    }

    pub(super) fn publish(&self, id: &str, revision: i64, bytes: &[u8]) -> Result<()> {
        use std::io::Write as _;
        let mut temp = tempfile::NamedTempFile::new_in(&self.0).map_err(|_| FAILED)?;
        temp.write_all(bytes)
            .and_then(|()| temp.as_file().sync_all())
            .map_err(|_| FAILED)?;
        let mut db = self.db()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(sql)?;
        let updated = tx
            .execute(
                "UPDATE notes SET packaged=?2 WHERE id=?1 AND revision=?2",
                params![id, revision],
            )
            .map_err(sql)?;
        if updated != 1 {
            return Err(CHANGED);
        }
        temp.persist(self.0.join(format!("{id}.cpr")))
            .map_err(|_| FAILED)?;
        tx.commit().map_err(sql)
    }
}
