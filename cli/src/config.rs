//! The config file as this client reads it: its `[daemon]` section, a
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
    pub daemon: DaemonSettings,
    /// `[remote]`, which does nothing now; the Host's command says so.
    pub remote: Option<RemoteSettings>,
    /// Worth telling the user: the file read is `tui.toml`, which should be renamed.
    pub notice: Option<String>,
}

/// The per-user daemon that runs agents (`weave daemon`).
#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DaemonSettings {
    /// Run agents in the daemon, so threads outlive clients (default true). Without it each
    /// `weave` runs its own, as `--no-daemon` does.
    pub enabled: Option<bool>,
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

impl Config {
    /// Load `path`, or the default location. A missing default file is an empty config.
    pub fn load(path: Option<&Path>) -> anyhow::Result<Self> {
        let loaded = weave_agents::Config::load(path)?;
        Ok(Self {
            daemon: section(&loaded.config.daemon, "daemon")?,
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
