//! The config file as this client reads it: its own sections, `[tui]`, `[daemon]` and `[rex]`, a
//! `[remote]` left from before WVE-197, and the Host's (`weave_agents::config`), for running agents
//! outside the Host.

use std::net::SocketAddr;
use std::path::Path;

use anyhow::Context;
use serde::Deserialize;
use serde::de::DeserializeOwned;

pub struct Config {
    /// The file as a whole, for its agent and MCP server sections.
    pub agents: weave_agents::Config,
    pub tui: TuiConfig,
    pub daemon: DaemonSettings,
    /// `[remote]`, which does nothing now; the Host's command says so.
    pub remote: Option<RemoteSettings>,
    pub rex: RexSettings,
    /// Worth telling the user: the file read is `tui.toml`, which should be renamed.
    pub notice: Option<String>,
}

/// The per-user daemon that runs agents (`weave daemon`).
#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DaemonSettings {
    /// Run agents in the daemon, so threads outlive the TUI (default true). Without it each
    /// `weave` runs its own, as `--no-daemon` does.
    pub enabled: Option<bool>,
}

/// Threads that need the person, as tabs in the Rex on this computer, each running the TUI on its
/// thread (WVE-167, ADR 0025, WVE-264).
#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RexSettings {
    /// Open one when a thread starts waiting on the person with nobody attached, or a paired
    /// device opens or resumes it (by default for the person's own Host, where `rex` is
    /// installed, and not for one in another `$WEAVE_DAEMON_DIR`).
    pub open_threads: Option<bool>,
}

/// `[remote]`, where the Host listened for remote clients behind its own Tailscale Serve entry
/// until they reached it through the Dispatcher (WVE-197). It does nothing now but say where that
/// entry forwarded, so the Host removes it and no other; an unreadable one is as none.
#[derive(Debug, Default, Deserialize)]
pub struct RemoteSettings {
    /// The loopback address the Host listened on (default `127.0.0.1:7341`).
    pub listen: Option<String>,
    /// What `weave pair` told devices to connect to, routed by the person, in which case the
    /// Host made no Serve entry.
    pub url: Option<String>,
}

/// Where the Host listened for remote clients when the config didn't say.
pub const FORMER_LISTEN: &str = "127.0.0.1:7341";

impl RemoteSettings {
    /// Where the Serve entry the Host made forwarded to: `listen`, or the default when it isn't
    /// a loopback address and port, as the Host used then. None with a `url`: then it made none.
    pub fn former_listen(&self) -> Option<SocketAddr> {
        if self.url.is_some() {
            return None;
        }
        let configured = self
            .listen
            .as_deref()
            .and_then(|text| text.parse::<SocketAddr>().ok())
            .filter(|address| address.ip().is_loopback());
        configured.or_else(|| FORMER_LISTEN.parse().ok())
    }
}

#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TuiConfig {
    #[serde(default)]
    pub alternate_screen: AlternateScreen,
    /// Footer status line items, as Codex's `tui.status_line`: host (another computer's Host
    /// the thread is on, through the Dispatcher), model, agent, mode, directory, thread, context
    /// (the percentage used), and cost (at the right). Defaults to host, agent, model, mode,
    /// context, thread and cost.
    pub status_line: Option<Vec<String>>,
    /// Desktop notifications when a turn ends or the agent needs you (default true).
    pub notifications: Option<bool>,
    /// Keep the window title on the thread and activity (default true).
    pub terminal_title: Option<bool>,
    /// The Vim composer, with relative line numbers, for new blank threads and multi-line
    /// drafts; Ctrl+G switches to and from it (default false).
    pub vim: Option<bool>,
    /// Thumbnails of images, above the composer and in the fullscreen transcript, in terminals
    /// that draw images.
    #[serde(default)]
    pub images: Images,
    /// Mermaid diagrams in agent text drawn as text diagrams; false shows their source
    /// (default true).
    pub mermaid: Option<bool>,
    /// TeX math in agent text shown as Unicode; false shows its source (default true).
    pub math: Option<bool>,
    /// In a Rex pane, show a thread as two panes: its transcript, in Rex's own scrollback,
    /// over the composer (default true; WVE-258).
    pub split_in_rex: Option<bool>,
}

/// Whether to show images, in terminals that draw them with Kitty graphics placeholders.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Images {
    /// Where the terminal is known to draw them and says it does.
    #[default]
    Auto,
    Never,
}

/// Whether to run fullscreen on the alternate screen, as Codex's `tui.alternate_screen`.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum AlternateScreen {
    /// Fullscreen; reserved for exceptions where it works badly, as Codex makes for
    /// Terminal.app over SSH.
    #[default]
    Auto,
    Always,
    /// Inline: a viewport below the prompt, with history in the terminal's scrollback.
    Never,
}

impl Config {
    /// Load `path`, or the default location. A missing default file is an empty config.
    pub fn load(path: Option<&Path>) -> anyhow::Result<Self> {
        let loaded = weave_agents::Config::load(path)?;
        Ok(Self {
            tui: section(&loaded.config.tui, "tui")?,
            daemon: section(&loaded.config.daemon, "daemon")?,
            rex: section(&loaded.config.rex, "rex")?,
            remote: loaded
                .config
                .remote
                .as_ref()
                .map(|table| section(table, "remote").unwrap_or_default()),
            agents: loaded.config,
            notice: loaded.notice,
        })
    }
}

fn section<T: DeserializeOwned>(table: &toml::Table, name: &str) -> anyhow::Result<T> {
    toml::Value::Table(table.clone())
        .try_into()
        .with_context(|| format!("reading the config file's [{name}]"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unknown_keys_in_the_clients_sections_are_rejected() {
        let config: weave_agents::Config =
            toml::from_str("[tui]\nalternate_screen = \"sometimes\"").expect("the Host's view");
        assert!(section::<TuiConfig>(&config.tui, "tui").is_err());
        let config: weave_agents::Config = toml::from_str(
            "[tui]\nvim = true\nimages = \"never\"\nmermaid = false\n[daemon]\nenabled = false",
        )
        .expect("valid");
        let tui: TuiConfig = section(&config.tui, "tui").expect("tui");
        let daemon: DaemonSettings = section(&config.daemon, "daemon").expect("daemon");
        assert_eq!(
            (tui.vim, tui.images, tui.mermaid, tui.math, daemon.enabled),
            (Some(true), Images::Never, Some(false), None, Some(false))
        );
    }

    #[test]
    fn a_remote_says_only_where_the_hosts_serve_entry_forwarded() {
        let remote = |text: &str| -> Option<RemoteSettings> {
            let config: weave_agents::Config = toml::from_str(text).expect("valid");
            config
                .remote
                .as_ref()
                .map(|table| section(table, "remote").unwrap_or_default())
        };
        let none: weave_agents::Config = toml::from_str("").expect("empty");
        assert!(none.remote.is_none());
        let former = |text: &str| remote(text).expect("a [remote]").former_listen();
        assert_eq!(
            former("[remote]\n").map(|address| address.to_string()),
            Some(FORMER_LISTEN.to_owned())
        );
        assert_eq!(
            former("[remote]\nlisten = \"[::1]:9000\"").map(|address| address.port()),
            Some(9000)
        );
        // What the Host refused to listen on, it didn't: it used the default.
        assert_eq!(
            former("[remote]\nlisten = \"0.0.0.0:7400\"").map(|address| address.port()),
            Some(7341)
        );
        // With a URL the person routed devices themselves, and the Host made no entry.
        assert_eq!(
            former("[remote]\nlisten = \"127.0.0.1:7400\"\nurl = \"wss://mac.example.ts.net\""),
            None
        );
        // Whatever else it says, it's read, and does nothing.
        assert!(remote("[remote]\norigins = []\nport = 1").is_some());
    }
}
