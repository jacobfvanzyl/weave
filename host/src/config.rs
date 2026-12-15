use std::collections::BTreeMap;
use std::path::Path;
use std::path::PathBuf;

use anyhow::Context;
use serde::Deserialize;

const FILE: &str = "config.toml";
/// Its name before the Host owned part of it, still read while it's the only one there.
const OLD_FILE: &str = "tui.toml";

#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Config {
    /// Host-level settings such as where new Project clones go by default.
    #[serde(default)]
    pub host: HostConfig,
    /// The TUI's section, for it to parse.
    #[serde(default)]
    pub tui: toml::Table,
    /// The daemon section clients read, for them to parse.
    #[serde(default)]
    pub daemon: toml::Table,
    /// What configured the Host's own remote access before WVE-197, for the CLI to say it does
    /// nothing now, and to find the Serve entry the Host made.
    #[serde(default)]
    pub remote: Option<toml::Table>,
    /// Threads in the Rex on this computer, for the CLI that runs the Host to parse.
    #[serde(default)]
    pub rex: toml::Table,
}
/// `[host]`: Host-level settings (WVE-217).
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct HostConfig {
    /// Fixed commands a Thread on another Host may request through the Dispatcher.
    #[serde(default)]
    pub operations: BTreeMap<String, OperationConfig>,
    /// Default parent directory for cloning Projects on this Host (absolute or under `~`).
    pub projects_root: Option<PathBuf>,
}

/// `[host.operations.<name>]`. Both paths must be absolute. No shell expansion.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct OperationConfig {
    pub program: PathBuf,
    #[serde(default)]
    pub args: Vec<String>,
    pub cwd: PathBuf,
}
pub struct Loaded {
    pub config: Config,
    pub notice: Option<String>,
}
impl Config {
    /// The config directory, honoring `XDG_CONFIG_HOME`.
    pub fn directory() -> Option<PathBuf> {
        let base = std::env::var_os("XDG_CONFIG_HOME")
            .filter(|dir| !dir.is_empty())
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".config")))?;
        Some(base.join("weave"))
    }

    /// The file to read in `directory`: `config.toml`, or `tui.toml` while only it exists.
    pub fn file_in(directory: &Path) -> (PathBuf, Option<String>) {
        let path = directory.join(FILE);
        let old = directory.join(OLD_FILE);
        if !path.exists() && old.exists() {
            let notice = format!(
                "Read {}; rename it to {FILE}, which weave reads first",
                old.display()
            );
            return (old, Some(notice));
        }
        (path, None)
    }

    /// Load `path`, or the default location. A missing default file is an empty config.
    pub fn load(path: Option<&Path>) -> anyhow::Result<Loaded> {
        let (path, required, notice) = match path {
            Some(path) => (path.to_owned(), true, None),
            None => match Self::directory() {
                Some(directory) => {
                    let (path, notice) = Self::file_in(&directory);
                    (path, false, notice)
                }
                None => {
                    return Ok(Loaded {
                        config: Self::default(),
                        notice: None,
                    });
                }
            },
        };
        let config: Self = match std::fs::read_to_string(&path) {
            Ok(text) => {
                let table: toml::Table =
                    toml::from_str(&text).with_context(|| format!("reading {}", path.display()))?;
                if [
                    "agents",
                    "default_agent",
                    "delegation",
                    "client_tools",
                    "host_tools",
                    "mcp_servers",
                ]
                .iter()
                .any(|k| table.contains_key(*k))
                {
                    anyhow::bail!(
                        "{} contains retired ACP settings. Remove agent, delegation and tool launch settings. Use weave thread create or weave bots add with a native Dispatcher.",
                        path.display()
                    )
                }
                table
                    .try_into()
                    .with_context(|| format!("reading {}", path.display()))?
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound && !required => {
                Self::default()
            }
            Err(error) => {
                return Err(error).with_context(|| format!("reading {}", path.display()));
            }
        };
        Ok(Loaded { config, notice })
    }
}

#[cfg(test)]
mod tests {
    use super::Config;

    #[test]
    fn rejects_retired_agent_settings_without_echoing_secrets() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.toml");
        for key in ["agents.fake", "delegation", "mcp_servers.example"] {
            std::fs::write(&path, format!("[{key}]\ncommand = 'private-data'")).unwrap();
            let err = Config::load(Some(&path)).err().unwrap().to_string();
            assert!(err.contains("retired ACP"));
            assert!(!err.contains("private-data"));
        }
    }
}
