//! A thread's terminals as Rex panes in the TUI's own tab (WVE-167, ADR 0018, ADR 0022), behind
//! detecting Rex: the TUI runs in a Rex pane (`REX_BLOCK`) and `rex` is on the `PATH`. Each pane runs `weave terminals attach <id>` and is only a place to show the terminal:
//! the TUI's thread panel starts, names and ends terminals, and closing a pane hides its terminal
//! here while it keeps running for every device.
//!
//! The first pane goes to the right of the TUI, and each later one below the last, in a column.
//! Rex doesn't say what a pane runs, so the TUI keeps which pane shows which terminal, for its own
//! pane, in `$XDG_STATE_HOME/weave/rex-panes.json`, and checks it against Rex's blocks: a
//! `/reload` stays in the same pane, so it finds its panes again. Everything here waits on `rex`,
//! so the app calls it off the UI thread.
//!
//! In Rex the TUI also splits itself in two (WVE-258): the TUI the person started keeps the
//! composer, and a transcript pane above it, `weave --resume <thread> --transcript-for <block>`,
//! writes the thread into Rex's own scrollback, which Rex scrolls smoothly while the composer
//! stays in view. The composer keeps its transcript pane in
//! `$XDG_STATE_HOME/weave/rex-transcripts.json`, as it keeps terminal panes, and sizes its own
//! pane to what it shows. Rex can't group panes, so the composer keeps the two together
//! (WVE-262): it puts its transcript pane back above itself when either moves, and closing
//! either closes both.

use std::collections::BTreeMap;
use std::path::Path;
use std::path::PathBuf;
use std::process::Command;

use serde::Deserialize;
use serde::Serialize;

use crate::palette;

/// How much of the tab the column of terminals takes, beside the TUI.
const COLUMN_PERCENT: u8 = 40;
/// The variables `weave terminals attach` needs from the TUI to find the same Host, which a
/// Rex pane started from the login shell's environment wouldn't have.
const PASSED: [&str; 3] = ["WEAVE_DAEMON_DIR", "XDG_STATE_HOME", "XDG_RUNTIME_DIR"];

/// The variables a pane's weave needs from the TUI to find the same Host and config, which a
/// Rex pane started from the login shell's environment wouldn't have.
const TRANSCRIPT_PASSED: [&str; 4] = [
    "WEAVE_DAEMON_DIR",
    "XDG_STATE_HOME",
    "XDG_RUNTIME_DIR",
    "XDG_CONFIG_HOME",
];
/// Where the details of a thread show, over its panes: a floating layer, as fractions of the
/// window, leaving an edge of the tab in sight.
const DETAIL_BOUNDS: [f64; 4] = [0.03, 0.03, 0.94, 0.94];
/// The fewest rows the transcript pane keeps when the composer grows.
const TRANSCRIPT_MIN_ROWS: u16 = 5;

/// The columns the composer had when it placed the transcript pane, which share them: the
/// pane waits for them before it replays the thread, which would otherwise wrap at whatever
/// width Rex opened it at (WVE-261).
pub const PANE_COLUMNS: &str = "WEAVE_PANE_COLUMNS";
/// The composer's pane takes at most two thirds of the split, as the fullscreen TUI's bottom
/// pane takes of its screen, but may always take this many rows.
const COMPOSER_CAP_FLOOR: u16 = 8;

/// The transcript pane above a composer, and the thread it shows.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TranscriptPane {
    pub thread: String,
    pub block: String,
}

/// A terminal's pane, in the order they were placed.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Pane {
    pub terminal: String,
    pub block: String,
}

/// The Rex pane the TUI runs in, and how to reach Rex.
#[derive(Clone, Debug)]
pub struct Rex {
    session: String,
    block: String,
    rex: PathBuf,
    /// The record of panes, when there's a state directory.
    record: Option<PathBuf>,
    /// The record of transcript panes, when there's a state directory.
    transcripts: Option<PathBuf>,
    /// What runs in a pane: this weave.
    weave: PathBuf,
    /// Where the transcript pane logs, when this TUI logs.
    transcript_log: Option<PathBuf>,
}

impl Rex {
    /// The Rex pane this TUI runs in, when it runs in one and `rex` is on the `PATH`.
    pub fn detect() -> Option<Self> {
        let var = |name: &str| std::env::var(name).ok().filter(|value| !value.is_empty());
        let block = var("REX_BLOCK")?;
        // Rex no longer sets `REX_SESSION`; a block's id names its session to `rex -s` too.
        let session = var("REX_SESSION").unwrap_or_else(|| block.clone());
        let rex = find_on_path("rex")?;
        let weave = std::env::current_exe().ok()?;
        Some(Self {
            session,
            block,
            rex,
            record: record_location(),
            transcripts: transcripts_location(),
            weave,
            transcript_log: None,
        })
    }

    /// The panes this TUI placed that Rex still has, in order.
    pub fn placed(&self) -> Vec<Pane> {
        let recorded = self.recorded();
        let Ok(blocks) = self.blocks() else {
            return recorded;
        };
        let alive: Vec<Pane> = recorded
            .into_iter()
            .filter(|pane| blocks.contains(&pane.block))
            .collect();
        self.save(&alive);
        alive
    }

    /// Show `terminal` in a pane of its own, labelled `label`, below the last of `panes` or to
    /// the right of the TUI; or focus its pane if it has one. The panes after.
    pub fn show(&self, panes: &[Pane], terminal: &str, label: &str) -> Result<Vec<Pane>, String> {
        let mut panes = panes.to_vec();
        if let Some(pane) = panes.iter().find(|pane| pane.terminal == terminal) {
            self.rex(&["focus", "-s", &self.session, &pane.block])?;
            return Ok(panes);
        }
        let (anchor, direction, ratio) = match panes.last() {
            Some(last) => (last.block.as_str(), "below", 50),
            None => (self.block.as_str(), "right", COLUMN_PERCENT),
        };
        let ratio = ratio.to_string();
        let mut args: Vec<String> = [
            "split",
            "-s",
            &self.session,
            "-b",
            anchor,
            "--split",
            direction,
            "--ratio",
            &ratio,
            "--label",
            label,
            "--shell",
            "none",
            "--json",
            "--",
        ]
        .iter()
        .map(|arg| (*arg).to_owned())
        .collect();
        args.extend(self.attach_command(terminal));
        let output = self.rex_owned(&args)?;
        let block = serde_json::from_str::<Split>(&output)
            .ok()
            .and_then(|split| split.block_ids.into_iter().next())
            .ok_or_else(|| format!("rex split said nothing of the pane: {output}"))?;
        panes.push(Pane {
            terminal: terminal.to_owned(),
            block,
        });
        self.save(&panes);
        Ok(panes)
    }

    /// Close `terminal`'s pane, which leaves the terminal running. The panes after.
    pub fn hide(&self, panes: &[Pane], terminal: &str) -> Result<Vec<Pane>, String> {
        let mut panes = panes.to_vec();
        if let Some(index) = panes.iter().position(|pane| pane.terminal == terminal) {
            let pane = panes.remove(index);
            // A pane already gone is hidden as well.
            let _ = self.rex(&["block", "close", "-s", &self.session, &pane.block]);
            self.save(&panes);
        }
        Ok(panes)
    }

    /// Have the transcript pane log beside `log`, this TUI's log file: `weave.log` gives
    /// `weave.transcript.log`.
    pub fn with_transcript_log(mut self, log: Option<&Path>) -> Self {
        self.transcript_log = log.map(|log| {
            let name = match (log.file_stem(), log.extension()) {
                (Some(stem), Some(extension)) => format!(
                    "{}.transcript.{}",
                    stem.to_string_lossy(),
                    extension.to_string_lossy()
                ),
                _ => format!("{}.transcript", log.display()),
            };
            log.with_file_name(name)
        });
        self
    }

    /// The transcript pane this composer placed before a `/reload`, if Rex still has it.
    pub fn placed_transcript(&self) -> Option<TranscriptPane> {
        let path = self.transcripts.as_deref()?;
        let pane = read_transcripts(path).remove(&self.key())?;
        let blocks = self.blocks().ok()?;
        if blocks.contains(&pane.block) {
            Some(pane)
        } else {
            self.save_transcript(None);
            None
        }
    }

    /// Show `thread` in the transcript pane above this TUI: `current` if it shows it already,
    /// or a new pane in its place, `rows` rows short of this one's `height`.
    pub fn show_transcript(
        &self,
        current: Option<&TranscriptPane>,
        thread: &str,
        width: u16,
        height: u16,
        rows: u16,
    ) -> Result<TranscriptPane, String> {
        if let Some(pane) = current.filter(|pane| pane.thread == thread) {
            return Ok(pane.clone());
        }
        if let Some(pane) = current {
            self.close_transcript(pane);
        }
        let ratio = transcript_percent(height, rows).to_string();
        let mut args: Vec<String> = [
            "split",
            "-s",
            &self.session,
            "-b",
            &self.block,
            "--split",
            "above",
            "--ratio",
            &ratio,
            "--focus=false",
            "--shell",
            "none",
            "--json",
            "--",
        ]
        .iter()
        .map(|arg| (*arg).to_owned())
        .collect();
        args.extend(self.transcript_command(thread, width));
        let output = self.rex_owned(&args)?;
        let block = serde_json::from_str::<Split>(&output)
            .ok()
            .and_then(|split| split.block_ids.into_iter().next())
            .ok_or_else(|| format!("rex split said nothing of the pane: {output}"))?;
        let pane = TranscriptPane {
            thread: thread.to_owned(),
            block,
        };
        self.save_transcript(Some(&pane));
        Ok(pane)
    }

    /// Close the transcript pane, which ends the weave in it. It's forgotten first, so the pane
    /// knows its composer closed it rather than the person (`kept_as_transcript`), and kept if
    /// Rex couldn't close it, as when Rex itself is stopping, so the composer finds it again.
    pub fn close_transcript(&self, pane: &TranscriptPane) {
        self.save_transcript(None);
        // A pane already gone is closed as well.
        if self.close_block(&pane.block).is_err() {
            self.save_transcript(Some(pane));
        }
    }

    /// Whether a composer still keeps this pane as its transcript pane: one that closes it
    /// forgets it first, so a pane closed while kept was closed by the person (WVE-262).
    pub fn kept_as_transcript(&self) -> bool {
        self.transcripts.as_deref().is_some_and(|path| {
            read_transcripts(path)
                .values()
                .any(|pane| pane.block == self.block)
        })
    }

    /// Close another of the session's blocks, which ends its program with SIGHUP. The block
    /// names its session, as this pane's own may already be closed.
    pub fn close_block(&self, block: &str) -> Result<(), String> {
        self.rex(&["block", "close", "-s", block, block]).map(drop)
    }

    /// Whether Rex still has `block`, when it can say.
    pub fn has_block(&self, block: &str) -> Option<bool> {
        self.blocks()
            .ok()
            .map(|blocks| blocks.iter().any(|known| known == block))
    }

    /// Where the transcript pane is, against this composer (WVE-262).
    pub fn pair(&self, pane: &TranscriptPane) -> Result<Pair, String> {
        let output = self.rex(&["api", "call", "-s", &self.session, "session.view", "{}"])?;
        let view: View = serde_json::from_str(&output).map_err(|error| error.to_string())?;
        Ok(match pair_in(&view, &pane.block, &self.block) {
            // Out of every layout, but still running: detached, and placed again by a move.
            Pair::Gone if self.has_block(&pane.block) != Some(false) => Pair::Apart,
            pair => pair,
        })
    }

    /// Put the transcript pane back directly above this composer, where it moved from or
    /// wherever it went, the pane above taking `ratio` of the two.
    pub fn bring_above(&self, pane: &TranscriptPane, ratio: f64) -> Result<(), String> {
        let arguments = serde_json::json!({
            "block_id": pane.block,
            "anchor_block_id": self.block,
            "direction": "vertical",
            "side": "before",
            "ratio": ratio.clamp(0.01, 0.99),
        });
        self.rex(&[
            "api",
            "call",
            "-s",
            &self.session,
            "session.move_block",
            &arguments.to_string(),
        ])
        .map(drop)
    }

    /// Scroll the transcript pane back to its latest output in each Rex app showing it, after a
    /// prompt is sent. An app scrolls only the pane it has focused, so the transcript pane takes
    /// focus for the moment it takes, and this composer takes it back.
    pub fn scroll_to_live(&self, pane: &TranscriptPane) {
        let Ok(output) = self.rex(&[
            "api",
            "call",
            "-s",
            &self.session,
            "session.list_clients",
            "{}",
        ]) else {
            return;
        };
        let apps: Vec<String> = serde_json::from_str::<Clients>(&output)
            .map(|listed| {
                listed
                    .clients
                    .into_iter()
                    .filter(|client| client.info.kind == "app")
                    .map(|client| client.client_id)
                    .collect()
            })
            .unwrap_or_default();
        if apps.is_empty()
            || self
                .rex(&["focus", "-s", &self.session, &pane.block])
                .is_err()
        {
            return;
        }
        for app in apps {
            let arguments = serde_json::json!({
                "client_id": app,
                "action": "client.scroll.bottom",
                "block_id": pane.block,
            });
            if let Err(error) = self.rex(&["api", "call", "client.perform", &arguments.to_string()])
            {
                tracing::debug!(%error, "an app didn't scroll the transcript pane");
            }
        }
        let _ = self.rex(&["focus", "-s", &self.session, &self.block]);
    }

    /// Give this TUI's pane `rows` rows, taken from or given to the transcript pane above it:
    /// at most two thirds of the two, and never the transcript pane's last few. Returns the
    /// share of the two it left the pane above.
    pub fn fit(&self, pane: &TranscriptPane, height: u16, rows: u16) -> Result<f64, String> {
        let output = self.rex(&[
            "block",
            "call",
            "-s",
            &self.session,
            "-b",
            &pane.block,
            "size",
        ])?;
        let above = serde_json::from_str::<Size>(&output)
            .map_err(|error| format!("rex said no size: {error}"))?
            .rows;
        let total = above.saturating_add(height);
        if total == 0 {
            return Err("Rex gave the panes no rows".to_owned());
        }
        let most = (total / 3 * 2)
            .max(COMPOSER_CAP_FLOOR)
            .min(total.saturating_sub(TRANSCRIPT_MIN_ROWS));
        let rows = rows.min(most).max(1);
        let ratio = (f64::from(total - rows) / f64::from(total)).clamp(0.01, 0.99);
        // `rex api call -s` fills in the session's id.
        let arguments = serde_json::json!({
            "before_block_id": pane.block,
            "after_block_id": self.block,
            "direction": "vertical",
            "ratio": ratio,
        });
        self.rex(&[
            "api",
            "call",
            "-s",
            &self.session,
            "session.resize_pane",
            &arguments.to_string(),
        ])
        .map(|_| ratio)
    }

    /// Show `thread` in detail in a floating layer over this pane's tab, focused, running
    /// `weave --resume <thread> --detail`, which closes it on Esc (WVE-261).
    pub fn show_detail(&self, thread: &str) -> Result<(), String> {
        let mut command = pane_env();
        command.push(self.weave.display().to_string());
        command.extend(["--resume", thread, "--detail"].map(str::to_owned));
        let arguments = serde_json::json!({
            "bounds": DETAIL_BOUNDS,
            "layout": {
                "block": {
                    "flavor": "com.superlogical.terminal.shell",
                    "label": "details",
                    "options": { "shell": "none", "command": command },
                },
            },
            "focus": true,
        });
        self.rex(&[
            "api",
            "call",
            "-s",
            &self.session,
            "session.new_layer",
            &arguments.to_string(),
        ])
        .map(drop)
    }

    /// Focus `block`, and type `text` into it: for the transcript pane, which hands what's
    /// typed in it to its composer.
    pub fn hand_to(&self, block: &str, text: Option<&str>) {
        let _ = self.rex(&["focus", "-s", &self.session, block]);
        if let Some(text) = text.filter(|text| !text.is_empty()) {
            let _ = self.rex(&["send", "-s", &self.session, "-b", block, text]);
        }
    }

    /// The command the transcript pane runs: this weave on `thread`, with what finds the same
    /// Host and config.
    fn transcript_command(&self, thread: &str, width: u16) -> Vec<String> {
        let mut command = pane_env();
        if command.is_empty() {
            command.push("/usr/bin/env".to_owned());
        }
        // Rex opens the pane at its default width and gives it the column's just after.
        command.push(format!("{PANE_COLUMNS}={width}"));
        command.push(self.weave.display().to_string());
        command.extend(["--resume", thread, "--transcript-for", &self.block].map(str::to_owned));
        if let Some(log) = &self.transcript_log {
            command.extend(["--log-file".to_owned(), log.display().to_string()]);
        }
        command
    }

    fn save_transcript(&self, pane: Option<&TranscriptPane>) {
        let Some(path) = &self.transcripts else {
            return;
        };
        let mut record = read_transcripts(path);
        match pane {
            Some(pane) => record.insert(self.key(), pane.clone()),
            None => record.remove(&self.key()),
        };
        write_json(path, &record);
    }

    /// Close the TUI's own pane when it's the only one in its tab, which closes the tab: for a
    /// TUI quitting because its thread was closed. Rex ends the TUI with its pane, so this is
    /// the last thing it does.
    pub fn close_if_alone(&self) {
        let Ok(output) = self.rex(&["block", "ls", "-s", &self.session, "--json"]) else {
            return;
        };
        let Ok(listed) = serde_json::from_str::<Blocks>(&output) else {
            return;
        };
        let window = listed
            .blocks
            .iter()
            .find(|block| block.block_id == self.block)
            .and_then(|block| block.window_id.clone());
        let alone = window.is_some()
            && listed
                .blocks
                .iter()
                .filter(|block| block.window_id == window)
                .count()
                == 1;
        if alone {
            let _ = self.rex(&["block", "close", "-s", &self.session, &self.block]);
        }
    }

    /// The command a pane runs: `weave terminals attach <id>`, with what finds the same Host.
    fn attach_command(&self, terminal: &str) -> Vec<String> {
        let mut command = passed_env(&PASSED);
        command.push(self.weave.display().to_string());
        command.extend(["terminals", "attach", terminal].map(str::to_owned));
        command
    }

    /// The thread's blocks, by id.
    fn blocks(&self) -> Result<Vec<String>, String> {
        let output = self.rex(&["block", "ls", "-s", &self.session, "--json"])?;
        let listed: Blocks = serde_json::from_str(&output).map_err(|error| error.to_string())?;
        Ok(listed
            .blocks
            .into_iter()
            .map(|block| block.block_id)
            .collect())
    }

    fn rex(&self, args: &[&str]) -> Result<String, String> {
        let args: Vec<String> = args.iter().map(|arg| (*arg).to_owned()).collect();
        self.rex_owned(&args)
    }

    fn rex_owned(&self, args: &[String]) -> Result<String, String> {
        let output = Command::new(&self.rex)
            .arg("--autostart=false")
            .args(args)
            .output()
            .map_err(|error| format!("running rex: {error}"))?;
        if output.status.success() {
            Ok(String::from_utf8_lossy(&output.stdout).into_owned())
        } else {
            let stderr = String::from_utf8_lossy(&output.stderr);
            Err(stderr.trim().to_owned())
        }
    }

    /// This pane's key in the record.
    fn key(&self) -> String {
        format!("{}/{}", self.session, self.block)
    }

    fn recorded(&self) -> Vec<Pane> {
        self.record
            .as_deref()
            .map(read_record)
            .and_then(|mut record| record.remove(&self.key()))
            .unwrap_or_default()
    }

    fn save(&self, panes: &[Pane]) {
        let Some(path) = &self.record else { return };
        let mut record = read_record(path);
        if panes.is_empty() {
            record.remove(&self.key());
        } else {
            record.insert(self.key(), panes.to_vec());
        }
        write_json(path, &record);
    }
}

/// `/usr/bin/env` with what a thread's other panes need from this TUI: what finds the same Host
/// and config, and the terminal's colors, which Rex may not have given a new pane yet.
fn pane_env() -> Vec<String> {
    let mut command = passed_env(&TRANSCRIPT_PASSED);
    if let Some(colors) = palette::current().handed_on() {
        if command.is_empty() {
            command.push("/usr/bin/env".to_owned());
        }
        command.push(format!("{}={colors}", palette::INHERITED));
    }
    command
}

/// `/usr/bin/env` with those of `names` this process has set, to start a pane's weave with
/// them; nothing when it has none.
fn passed_env(names: &[&str]) -> Vec<String> {
    let passed: Vec<String> = names
        .iter()
        .filter_map(|name| {
            std::env::var(name)
                .ok()
                .filter(|value| !value.is_empty())
                .map(|value| format!("{name}={value}"))
        })
        .collect();
    let mut command = Vec::new();
    if !passed.is_empty() {
        command.push("/usr/bin/env".to_owned());
        command.extend(passed);
    }
    command
}

/// The share of a pane `height` rows high that a transcript pane split above it takes, leaving
/// `rows` below, as `rex split --ratio` takes it.
fn transcript_percent(height: u16, rows: u16) -> u8 {
    if height == 0 {
        return 75;
    }
    let left = u32::from(height.saturating_sub(rows));
    let percent = left * 100 / u32::from(height);
    u8::try_from(percent.clamp(1, 99)).unwrap_or(75)
}

fn write_json(path: &Path, value: &impl Serialize) {
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(text) = serde_json::to_string_pretty(value) {
        let _ = std::fs::write(path, text);
    }
}

#[derive(Deserialize)]
struct Split {
    #[serde(default)]
    block_ids: Vec<String>,
}

/// Where a composer's transcript pane is (WVE-262).
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Pair {
    /// Directly above the composer, taking this share of their split.
    Together(f64),
    /// Somewhere else, or detached from every window.
    Apart,
    /// Rex no longer has it.
    Gone,
    /// The composer isn't in any window's layout, as while it's detached: left alone.
    Unplaced,
}

/// A split ratio Balance Splits leaves: an even split, which the composer never asks for.
pub fn balanced(ratio: f64) -> bool {
    (ratio - 0.5).abs() < 1e-6
}

/// Where `transcript` is against `composer` in a session's view.
fn pair_in(view: &View, transcript: &str, composer: &str) -> Pair {
    let layouts: Vec<&Node> = view
        .windows
        .iter()
        .flatten()
        .flat_map(|window| window.layers.iter().flatten())
        .filter_map(|layer| layer.layout.as_ref())
        .collect();
    let Some(home) = layouts.iter().find(|layout| layout.holds(composer)) else {
        return Pair::Unplaced;
    };
    if let Some(split) = home.parent_of(composer)
        && split.direction == "vertical"
        && split.before.block_id.as_deref() == Some(transcript)
        && split.after.block_id.as_deref() == Some(composer)
    {
        return Pair::Together(split.ratio);
    }
    if layouts.iter().any(|layout| layout.holds(transcript)) {
        Pair::Apart
    } else {
        Pair::Gone
    }
}

/// A session's windows, as `session.view` gives them.
#[derive(Deserialize)]
struct View {
    #[serde(default)]
    windows: Option<Vec<Window>>,
}

#[derive(Deserialize)]
struct Window {
    #[serde(default)]
    layers: Option<Vec<Layer>>,
}

#[derive(Deserialize)]
struct Layer {
    #[serde(default)]
    layout: Option<Node>,
}

/// A layout: a block, or a split of two layouts.
#[derive(Deserialize)]
struct Node {
    #[serde(default)]
    block_id: Option<String>,
    #[serde(default)]
    split: Option<Box<Division>>,
}

#[derive(Deserialize)]
struct Division {
    direction: String,
    ratio: f64,
    before: Node,
    after: Node,
}

impl Node {
    fn holds(&self, block: &str) -> bool {
        self.block_id.as_deref() == Some(block)
            || self
                .split
                .as_ref()
                .is_some_and(|split| split.before.holds(block) || split.after.holds(block))
    }

    /// The split `block` is one side of.
    fn parent_of(&self, block: &str) -> Option<&Division> {
        let split = self.split.as_deref()?;
        if split.before.block_id.as_deref() == Some(block)
            || split.after.block_id.as_deref() == Some(block)
        {
            return Some(split);
        }
        split
            .before
            .parent_of(block)
            .or_else(|| split.after.parent_of(block))
    }
}

#[derive(Deserialize)]
struct Clients {
    #[serde(default)]
    clients: Vec<Client>,
}

#[derive(Deserialize)]
struct Client {
    client_id: String,
    #[serde(default)]
    info: ClientInfo,
}

#[derive(Default, Deserialize)]
struct ClientInfo {
    #[serde(default)]
    kind: String,
}

#[derive(Deserialize)]
struct Size {
    rows: u16,
}

#[derive(Deserialize)]
struct Blocks {
    #[serde(default)]
    blocks: Vec<Block>,
}

#[derive(Deserialize)]
struct Block {
    block_id: String,
    #[serde(default)]
    window_id: Option<String>,
}

/// Each TUI pane's terminal panes, by `<thread>/<block>`.
type Record = BTreeMap<String, Vec<Pane>>;

/// Each composer's transcript pane, by `<session>/<block>`.
type Transcripts = BTreeMap<String, TranscriptPane>;

fn read_transcripts(path: &Path) -> Transcripts {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

fn read_record(path: &Path) -> Record {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

fn record_location() -> Option<PathBuf> {
    state_file("rex-panes.json")
}

fn transcripts_location() -> Option<PathBuf> {
    state_file("rex-transcripts.json")
}

fn state_file(name: &str) -> Option<PathBuf> {
    let state = std::env::var_os("XDG_STATE_HOME")
        .filter(|dir| !dir.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("HOME")
                .filter(|home| !home.is_empty())
                .map(|home| PathBuf::from(home).join(".local/state"))
        })?;
    Some(state.join("weave").join(name))
}

fn find_on_path(name: &str) -> Option<PathBuf> {
    std::env::var_os("PATH").and_then(|path| {
        std::env::split_paths(&path)
            .map(|dir| dir.join(name))
            .find(|candidate| candidate.is_file())
    })
}

#[cfg(test)]
mod tests {
    use pretty_assertions::assert_eq;

    use super::*;

    /// A `rex` that logs its arguments and answers as Rex would.
    fn fake_rex(dir: &Path, blocks: &[&str]) -> PathBuf {
        let rex = dir.join("rex");
        let listed: Vec<String> = blocks
            .iter()
            .map(|block| format!(r#"{{"block_id": "{block}"}}"#))
            .collect();
        let script = format!(
            "#!/bin/sh\necho \"$@\" >> '{log}'\ncase \"$*\" in\n  \
             *' block ls '*) echo '{{\"blocks\": [{listed}]}}' ;;\n  \
             *' split -s '*) echo '{{\"block_ids\": [\"block:new-'$(wc -l < '{log}' | tr -d ' ')'\"]}}' ;;\n  \
             *' block call '*) echo '{{\"rows\": 30}}' ;;\n  \
             *' block close '*block:stuck) exit 1 ;;\n  \
             *' session.view '*) cat '{view}' ;;\n  \
             *' session.list_clients '*) echo '{clients}' ;;\n\
             esac\n",
            log = dir.join("log").display(),
            listed = listed.join(", "),
            view = dir.join("view.json").display(),
            clients = r#"{"clients": [{"client_id": "client:mac", "info": {"kind": "app"}}, {"client_id": "client:cli", "info": {"kind": "cli"}}]}"#,
        );
        std::fs::write(&rex, script).expect("rex");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&rex, std::fs::Permissions::from_mode(0o755)).expect("mode");
        }
        rex
    }

    fn rex_in(dir: &Path, blocks: &[&str]) -> Rex {
        Rex {
            session: "session:s".to_owned(),
            block: "block:tui".to_owned(),
            rex: fake_rex(dir, blocks),
            record: Some(dir.join("rex-panes.json")),
            transcripts: Some(dir.join("rex-transcripts.json")),
            weave: PathBuf::from("/bin/weave"),
            transcript_log: None,
        }
    }

    fn log(dir: &Path) -> Vec<String> {
        std::fs::read_to_string(dir.join("log"))
            .unwrap_or_default()
            .lines()
            .map(str::to_owned)
            .collect()
    }

    #[test]
    fn panes_stack_to_the_right_of_the_tui_and_focus_once_shown() {
        let dir = tempfile::tempdir().expect("tempdir");
        let rex = rex_in(dir.path(), &[]);
        let panes = rex.show(&[], "t-1", "tests").expect("shown");
        let panes = rex.show(&panes, "t-2", "server").expect("shown");
        let again = rex.show(&panes, "t-1", "tests").expect("focused");
        assert_eq!(again, panes);
        let log = log(dir.path());
        assert!(
            log[0].starts_with(
                "--autostart=false split -s session:s -b block:tui --split right --ratio 40 \
                 --label tests --shell none --json --"
            ),
            "{log:?}"
        );
        assert!(
            log[0].ends_with("/bin/weave terminals attach t-1"),
            "{log:?}"
        );
        assert!(
            log[1].contains(&format!("-b {} --split below --ratio 50", panes[0].block)),
            "{log:?}"
        );
        assert_eq!(
            log[2],
            format!("--autostart=false focus -s session:s {}", panes[0].block)
        );
    }

    #[test]
    fn the_transcript_pane_goes_above_the_composer_and_follows_its_thread() {
        let dir = tempfile::tempdir().expect("tempdir");
        let rex = rex_in(dir.path(), &[]);
        let first = rex
            .show_transcript(None, "t-1", 100, 40, 6)
            .expect("placed");
        // Shown already: nothing to do.
        assert_eq!(
            rex.show_transcript(Some(&first), "t-1", 100, 40, 6),
            Ok(first.clone())
        );
        let second = rex
            .show_transcript(Some(&first), "t-2", 100, 40, 6)
            .expect("replaced");
        assert_eq!(second.thread, "t-2");
        let log = log(dir.path());
        assert!(
            log[0].starts_with(
                "--autostart=false split -s session:s -b block:tui --split above --ratio 85 \
                 --focus=false --shell none --json --"
            ),
            "{log:?}"
        );
        assert!(
            log[0].ends_with(
                "WEAVE_PANE_COLUMNS=100 /bin/weave --resume t-1 --transcript-for block:tui"
            ),
            "{log:?}"
        );
        assert_eq!(
            log[1],
            format!(
                "--autostart=false block close -s {block} {block}",
                block = first.block
            )
        );
        assert_eq!(log.len(), 3, "{log:?}");

        // After a reload the composer finds it while Rex has it, and forgets it once gone.
        assert_eq!(
            rex_in(dir.path(), &[&second.block]).placed_transcript(),
            Some(second)
        );
        assert_eq!(rex_in(dir.path(), &[]).placed_transcript(), None);
        assert_eq!(
            rex_in(dir.path(), &[&first.block]).placed_transcript(),
            None
        );
    }

    #[test]
    fn the_transcript_pane_logs_beside_the_composer() {
        let dir = tempfile::tempdir().expect("tempdir");
        let rex = rex_in(dir.path(), &[]).with_transcript_log(Some(Path::new("/tmp/weave.log")));
        rex.show_transcript(None, "t-1", 100, 40, 6)
            .expect("placed");
        let log = log(dir.path());
        assert!(
            log[0].ends_with("--transcript-for block:tui --log-file /tmp/weave.transcript.log"),
            "{log:?}"
        );
    }

    #[test]
    fn the_composer_takes_the_rows_it_wants_from_the_transcript_pane() {
        let dir = tempfile::tempdir().expect("tempdir");
        let rex = rex_in(dir.path(), &[]);
        let pane = TranscriptPane {
            thread: "t-1".to_owned(),
            block: "block:above".to_owned(),
        };
        // Rex says the pane above has 30 rows, so the split has 40 and the composer wants 20.
        rex.fit(&pane, 10, 20).expect("fitted");
        // It takes no more than two thirds of the split.
        rex.fit(&pane, 10, 39).expect("fitted");
        let log = log(dir.path());
        assert_eq!(
            log[1],
            "--autostart=false api call -s session:s session.resize_pane \
             {\"before_block_id\":\"block:above\",\"after_block_id\":\"block:tui\",\
             \"direction\":\"vertical\",\"ratio\":0.5}"
        );
        assert!(log[3].ends_with(r#""ratio":0.35}"#), "{log:?}");
        assert_eq!(transcript_percent(40, 6), 85);
        assert_eq!(transcript_percent(4, 6), 1);
    }

    #[test]
    fn the_details_open_focused_in_a_floating_layer_over_the_tab() {
        let dir = tempfile::tempdir().expect("tempdir");
        rex_in(dir.path(), &[]).show_detail("t-1").expect("shown");
        let log = log(dir.path());
        let (call, arguments) = log[0]
            .split_once(" session.new_layer ")
            .unwrap_or_else(|| panic!("{log:?}"));
        assert_eq!(call, "--autostart=false api call -s session:s");
        let arguments: serde_json::Value = serde_json::from_str(arguments).expect("json");
        assert_eq!(arguments["focus"], true);
        assert_eq!(arguments["bounds"], serde_json::json!(DETAIL_BOUNDS));
        let block = &arguments["layout"]["block"];
        assert_eq!(block["flavor"], "com.superlogical.terminal.shell");
        assert_eq!(block["options"]["shell"], "none");
        let command: Vec<&str> = block["options"]["command"]
            .as_array()
            .expect("command")
            .iter()
            .filter_map(serde_json::Value::as_str)
            .collect();
        assert!(
            command.ends_with(&["/bin/weave", "--resume", "t-1", "--detail"]),
            "{command:?}"
        );
    }

    /// A session's view with `layout` as its one window's tiled layout, as Rex gives it.
    fn view(layout: serde_json::Value) -> String {
        serde_json::json!({
            "session_id": "session:s",
            "revision": 7,
            "windows": [{
                "window_id": "window:w",
                "layers": [{ "layer_id": "layer:l", "kind": "tiled", "layout": layout }],
            }],
        })
        .to_string()
    }

    fn block(id: &str) -> serde_json::Value {
        serde_json::json!({ "rect": [0, 0, 1, 1], "block_id": id })
    }

    fn split(
        direction: &str,
        ratio: f64,
        before: serde_json::Value,
        after: serde_json::Value,
    ) -> serde_json::Value {
        serde_json::json!({
            "rect": [0, 0, 1, 1],
            "split": { "split_id": "split:x", "direction": direction, "ratio": ratio, "before": before, "after": after },
        })
    }

    fn pair_of(view: &str) -> Pair {
        let view: View = serde_json::from_str(view).expect("view");
        pair_in(&view, "block:above", "block:tui")
    }

    #[test]
    fn the_composer_sees_whether_its_transcript_pane_is_still_directly_above_it() {
        let together = split("vertical", 0.7, block("block:above"), block("block:tui"));
        assert_eq!(pair_of(&view(together.clone())), Pair::Together(0.7));
        // A pane beside the pair leaves it together.
        assert_eq!(
            pair_of(&view(split(
                "horizontal",
                0.5,
                together,
                block("block:shell")
            ))),
            Pair::Together(0.7)
        );
        // The composer moved under another pane, leaving its transcript pane behind.
        assert_eq!(
            pair_of(&view(split(
                "vertical",
                0.7,
                block("block:above"),
                split("vertical", 0.5, block("block:shell"), block("block:tui")),
            ))),
            Pair::Apart
        );
        // Beside it, or below it, isn't above it.
        assert_eq!(
            pair_of(&view(split(
                "horizontal",
                0.5,
                block("block:above"),
                block("block:tui")
            ))),
            Pair::Apart
        );
        assert_eq!(
            pair_of(&view(split(
                "vertical",
                0.5,
                block("block:tui"),
                block("block:above")
            ))),
            Pair::Apart
        );
        // Closed, or in no window.
        assert_eq!(
            pair_of(&view(split(
                "vertical",
                0.5,
                block("block:shell"),
                block("block:tui")
            ))),
            Pair::Gone
        );
        assert_eq!(pair_of(&view(block("block:shell"))), Pair::Unplaced);
        assert_eq!(pair_of(r#"{"windows": null}"#), Pair::Unplaced);
        assert!(balanced(0.5));
        assert!(!balanced(0.7));
    }

    #[test]
    fn a_transcript_pane_moved_away_is_put_back_above_its_composer() {
        let dir = tempfile::tempdir().expect("tempdir");
        let pane = TranscriptPane {
            thread: "t-1".to_owned(),
            block: "block:above".to_owned(),
        };
        std::fs::write(
            dir.path().join("view.json"),
            view(split(
                "horizontal",
                0.5,
                block("block:tui"),
                block("block:shell"),
            )),
        )
        .expect("view");
        // Detached, it's in no window, but Rex still has it.
        assert_eq!(
            rex_in(dir.path(), &["block:above"]).pair(&pane),
            Ok(Pair::Apart)
        );
        assert_eq!(rex_in(dir.path(), &[]).pair(&pane), Ok(Pair::Gone));

        rex_in(dir.path(), &[])
            .bring_above(&pane, 0.8)
            .expect("moved");
        let log = log(dir.path());
        assert_eq!(
            log.last().map(String::as_str),
            Some(
                "--autostart=false api call -s session:s session.move_block \
                 {\"block_id\":\"block:above\",\"anchor_block_id\":\"block:tui\",\
                 \"direction\":\"vertical\",\"side\":\"before\",\"ratio\":0.8}"
            ),
            "{log:?}"
        );
    }

    #[test]
    fn a_closed_transcript_pane_is_forgotten_first_so_it_knows_who_closed_it() {
        let dir = tempfile::tempdir().expect("tempdir");
        let composer = rex_in(dir.path(), &[]);
        let placed = composer
            .show_transcript(None, "t-1", 100, 40, 6)
            .expect("placed");
        // The pane itself, in its own block.
        let transcript = Rex {
            block: placed.block.clone(),
            ..rex_in(dir.path(), &[])
        };
        // Kept: the person closing it closes its composer too.
        assert!(transcript.kept_as_transcript());
        composer.close_transcript(&placed);
        assert!(!transcript.kept_as_transcript());

        // Kept if Rex couldn't close it, so the composer finds it again.
        let stuck = TranscriptPane {
            thread: "t-1".to_owned(),
            block: "block:stuck".to_owned(),
        };
        composer.save_transcript(Some(&stuck));
        composer.close_transcript(&stuck);
        assert_eq!(
            read_transcripts(&dir.path().join("rex-transcripts.json")).get("session:s/block:tui"),
            Some(&stuck)
        );
    }

    #[test]
    fn sending_a_prompt_scrolls_the_transcript_pane_to_its_latest_output_in_each_app() {
        let dir = tempfile::tempdir().expect("tempdir");
        let pane = TranscriptPane {
            thread: "t-1".to_owned(),
            block: "block:above".to_owned(),
        };
        rex_in(dir.path(), &[]).scroll_to_live(&pane);
        assert_eq!(
            log(dir.path()),
            [
                "--autostart=false api call -s session:s session.list_clients {}",
                "--autostart=false focus -s session:s block:above",
                "--autostart=false api call client.perform \
                 {\"client_id\":\"client:mac\",\"action\":\"client.scroll.bottom\",\
                 \"block_id\":\"block:above\"}",
                "--autostart=false focus -s session:s block:tui",
            ]
        );
    }

    #[test]
    fn the_record_finds_the_panes_rex_still_has_and_hiding_closes_one() {
        let dir = tempfile::tempdir().expect("tempdir");
        let first = rex_in(dir.path(), &[]);
        let panes = first.show(&[], "t-1", "one").expect("shown");
        let panes = first.show(&panes, "t-2", "two").expect("shown");

        // After a reload, Rex still has only the second pane.
        let reloaded = rex_in(dir.path(), &[&panes[1].block]);
        assert_eq!(reloaded.placed(), [panes[1].clone()]);
        let hidden = reloaded.hide(&[panes[1].clone()], "t-2").expect("hidden");
        assert!(hidden.is_empty());
        assert!(
            log(dir.path()).last().is_some_and(
                |line| line.ends_with(&format!("block close -s session:s {}", panes[1].block))
            ),
            "{:?}",
            log(dir.path())
        );
        assert!(reloaded.recorded().is_empty());
    }
}
