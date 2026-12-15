//! Coppermind v3 capture files (ADR 0046). Callers supply stable IDs and a
//! drawing and preview from the same checkpoint. No file system or Apple APIs.
//! Only Pages of text and ink can be edited here. Refuse richer documents
//! before opening them rather than losing data on the next save.
mod package;
mod preview;

use std::collections::BTreeMap;

use anyhow::Result;
use anyhow::ensure;
use serde::Deserialize;
use serde::Serialize;

/// A cell's position in this vector determines Page order, never its identity.
#[derive(Debug, PartialEq)]
pub struct Note {
    pub id: String,
    pub title: String,
    pub cells: Vec<Cell>,
}

#[derive(Debug, PartialEq)]
pub struct Cell {
    pub id: String,
    pub title: String,
    pub content: Content,
}

#[derive(Debug, PartialEq)]
pub enum Content {
    Text(String),
    Ink(Ink),
}

#[derive(Debug, PartialEq)]
pub struct Ink {
    pub drawing: Vec<u8>,
    pub png: Vec<u8>,
    pub caption: String,
    /// Drawing-space origin and size, in points.
    pub bounds: [f64; 4],
    pub scale: f64,
    pub paper: Paper,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Paper {
    pub style: String,
    pub color: String,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Manifest {
    kind: String,
    version: u32,
    id: String,
    metadata: Metadata,
    #[serde(deserialize_with = "package::unique_map")]
    cells: BTreeMap<String, Entry>,
    page: Vec<String>,
    canvas: Canvas,
    previews: Previews,
    #[serde(deserialize_with = "package::unique_map")]
    sha256: BTreeMap<String, String>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Metadata {
    title: String,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Canvas {
    file: String,
    bindings: BTreeMap<String, serde_json::Value>,
}

// Fixed-length arrays admit only an empty JSON Canvas. A typed object also
// rejects duplicate fields, which parsing into a Value would silently merge.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EmptyCanvas {
    #[serde(rename = "nodes")]
    _nodes: [(); 0],
    #[serde(rename = "edges")]
    _edges: [(); 0],
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Previews {
    markdown: String,
    html: String,
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
enum Entry {
    Text {
        title: String,
        source: String,
    },
    Ink {
        title: String,
        drawing: String,
        preview: String,
        caption: String,
        bounds: [f64; 4],
        scale: f64,
        paper: Paper,
    },
}

fn valid_id(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

impl Note {
    fn validate(&self) -> Result<()> {
        ensure!(valid_id(&self.id), "invalid note ID");
        let mut ids = std::collections::BTreeSet::new();
        let mut bytes = self.title.len();
        ensure!(bytes <= package::LIMIT, "note too large");
        for cell in &self.cells {
            ensure!(
                valid_id(&cell.id) && ids.insert(cell.id.to_ascii_lowercase()),
                "invalid or repeated cell ID"
            );
            bytes += cell.title.len();
            match &cell.content {
                Content::Text(source) => bytes += source.len(),
                Content::Ink(ink) => {
                    let [x, y, w, h] = ink.bounds;
                    ensure!(
                        x.is_finite()
                            && y.is_finite()
                            && w > 0.0
                            && h > 0.0
                            && w.is_finite()
                            && h.is_finite()
                            && ink.scale.is_finite()
                            && ink.scale > 0.0,
                        "invalid ink geometry"
                    );
                    ensure!(!ink.drawing.is_empty(), "missing drawing");
                    let mut reader =
                        png::Decoder::new(std::io::Cursor::new(&ink.png)).read_info()?;
                    let info = reader.info();
                    ensure!(
                        info.animation_control.is_none()
                            && (f64::from(info.width) - w * ink.scale).abs() < 1.0
                            && (f64::from(info.height) - h * ink.scale).abs() < 1.0,
                        "preview dimensions differ from ink"
                    );
                    ensure!(
                        reader
                            .output_buffer_size()
                            .is_some_and(|n| n <= package::LIMIT),
                        "oversized ink preview"
                    );
                    while reader.next_row()?.is_some() {}
                    reader.finish()?;
                    bytes += ink.drawing.len()
                        + ink.png.len()
                        + ink.caption.len()
                        + ink.paper.style.len()
                        + ink.paper.color.len();
                }
            }
            ensure!(bytes <= package::LIMIT, "note too large");
        }
        Ok(())
    }

    /// Encode a complete snapshot, deriving all reading copies from these cells.
    pub fn encode(&self) -> Result<Vec<u8>> {
        self.validate()?;
        let mut files = package::Writer::new();
        let mut entries = BTreeMap::new();
        let mut page = Vec::new();
        let mut previews = preview::ReadingCopies::new(&self.title);
        for cell in &self.cells {
            let title = cell.title.clone();
            let entry = match &cell.content {
                Content::Text(source) => Entry::Text {
                    title,
                    source: source.clone(),
                },
                Content::Ink(ink) => {
                    let drawing = format!("assets/{}.drawing", cell.id);
                    let preview = format!("assets/{}.png", cell.id);
                    files.add(&drawing, &ink.drawing)?;
                    files.add(&preview, &ink.png)?;
                    Entry::Ink {
                        title,
                        drawing,
                        preview,
                        caption: ink.caption.clone(),
                        bounds: ink.bounds,
                        scale: ink.scale,
                        paper: ink.paper.clone(),
                    }
                }
            };
            previews.append(cell);
            page.push(cell.id.clone());
            entries.insert(cell.id.clone(), entry);
        }
        let (markdown, html) = previews.finish();
        files.add("note.md", markdown.as_bytes())?;
        files.add("read.html", html.as_bytes())?;
        files.add("note.canvas", br#"{"nodes":[],"edges":[]}"#)?;
        let manifest = Manifest {
            kind: "coppermind.document".into(),
            version: 3,
            id: self.id.clone(),
            metadata: Metadata {
                title: self.title.clone(),
            },
            cells: entries,
            page,
            canvas: Canvas {
                file: "note.canvas".into(),
                bindings: BTreeMap::new(),
            },
            previews: Previews {
                markdown: "note.md".into(),
                html: "read.html".into(),
            },
            sha256: BTreeMap::new(),
        };
        files.finish(manifest)
    }

    /// Validate all members before returning an editable Page. Never load
    /// packaged HTML in a web view. The manifest owns the text.
    pub fn decode(bytes: &[u8]) -> Result<Self> {
        let (mut manifest, mut files) = package::read(bytes)?;
        ensure!(
            manifest.canvas.bindings.is_empty(),
            "unsupported Canvas placements"
        );
        serde_json::from_slice::<EmptyCanvas>(&files.take(&manifest.canvas.file)?)?;
        files.take(&manifest.previews.markdown)?;
        files.take(&manifest.previews.html)?;
        let mut cells = Vec::new();
        for id in manifest.page {
            let (title, content) = match manifest
                .cells
                .remove(&id)
                .ok_or_else(|| anyhow::anyhow!("missing or repeated Page cell"))?
            {
                Entry::Text { title, source } => (title, Content::Text(source)),
                Entry::Ink {
                    title,
                    drawing,
                    preview,
                    caption,
                    bounds,
                    scale,
                    paper,
                } => (
                    title,
                    Content::Ink(Ink {
                        drawing: files.take(&drawing)?,
                        png: files.take(&preview)?,
                        caption,
                        bounds,
                        scale,
                        paper,
                    }),
                ),
            };
            cells.push(Cell { id, title, content });
        }
        ensure!(
            manifest.cells.is_empty() && files.is_empty(),
            "unsupported extra content"
        );
        let note = Self {
            id: manifest.id,
            title: manifest.metadata.title,
            cells,
        };
        note.validate()?;
        Ok(note)
    }
}
