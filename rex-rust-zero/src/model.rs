//! Server identifiers are opaque. A Project label filter is a demo concern.
use serde::Deserialize;
use serde::Deserializer;
use serde_json::Value;

pub(crate) fn list<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    d: D,
) -> Result<Vec<T>, D::Error> {
    Ok(Option::<Vec<T>>::deserialize(d)?.unwrap_or_default())
}

#[derive(Debug, Deserialize)]
pub struct Session {
    pub session_id: String,
    pub label: String,
}

#[derive(Debug, Deserialize)]
pub struct Directory {
    #[serde(default, deserialize_with = "list")]
    pub sessions: Vec<Session>,
}

#[derive(Debug, Deserialize)]
pub struct Host {
    pub id: Option<String>,
    pub label: String,
}

#[derive(Debug, Deserialize)]
pub struct View {
    pub session_id: String,
    pub revision: u64,
    pub active_window_id: Option<String>,
    #[serde(default, deserialize_with = "list")]
    pub windows: Vec<Window>,
}

#[derive(Debug, Deserialize)]
pub struct Window {
    pub window_id: String,
    #[serde(default)]
    pub label: String,
    pub focused_block_id: Option<String>,
    #[serde(default, deserialize_with = "list")]
    pub layers: Vec<Layer>,
}

#[derive(Debug, Deserialize)]
pub struct Layer {
    #[serde(default, deserialize_with = "list")]
    pub blocks: Vec<Block>,
}

#[derive(Debug, Deserialize)]
pub struct Block {
    pub block_id: String,
    #[serde(default)]
    pub label: String,
    pub host: Option<String>,
    #[serde(default)]
    pub flavor: String,
    #[serde(default)]
    pub creator_name: String,
    pub availability: Option<Value>,
}

impl Block {
    pub fn shell(&self) -> bool {
        self.creator_name == "com.superlogical.terminal"
            && self.flavor == "com.superlogical.terminal.shell"
            && self.availability.is_none()
    }
}

impl Window {
    pub fn blocks(&self) -> impl Iterator<Item = &Block> {
        self.layers.iter().flat_map(|l| &l.blocks)
    }
}

impl View {
    /// A missing explicit selection must never redirect input to another shell.
    pub fn select(&self, requested: Option<&str>) -> Option<&Block> {
        let shells = || {
            self.windows
                .iter()
                .flat_map(Window::blocks)
                .filter(|b| b.shell())
        };
        let by_id = |id: &str| shells().find(|b| b.block_id == id);
        if let Some(id) = requested {
            return by_id(id);
        }
        self.windows
            .iter()
            .find(|w| Some(&w.window_id) == self.active_window_id.as_ref())
            .and_then(|w| w.focused_block_id.as_deref())
            .and_then(by_id)
            .or_else(|| shells().next())
    }
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
pub struct Size {
    pub cols: u16,
    pub rows: u16,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Event {
    Snapshot(Vec<u8>),
    Output(Vec<u8>),
    Resize { size: Size, owner: Option<String> },
    Exit(i32),
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Command {
    Fit { size: Size },
    Input { text: String },
}
