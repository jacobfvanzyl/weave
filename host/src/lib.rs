mod client;
pub mod config;
mod credentials;
mod devices;
mod dispatcher;
mod dotfiles;
pub mod environment;
mod files;
mod git;
pub mod git_credentials;
pub mod mcp;
pub mod nvim;
mod operations;
pub mod paths;
pub mod remotes;
mod repos;
pub mod screens;
mod serve_entry;
mod sessions;
pub mod socket;
mod storage;
mod streams;
pub mod terminals;
mod tickets;

use std::collections::BTreeMap;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::AtomicU64;
use std::time::Duration;
use std::time::Instant;

use crate::environment::Environment;
use crate::environment::LiveEnvironment;
use agent_client_protocol::Channel;
use agent_client_protocol::ConnectTo;
use agent_client_protocol::Error;
use tokio::net::UnixListener;
use tokio::sync::watch;
use weave_host_protocol::Host;
use weave_host_protocol::PROTOCOL_VERSION;
use weave_host_protocol::errors;
use weave_host_protocol::host::EnvironmentRetry;
use weave_host_protocol::host::EnvironmentSource;
use weave_host_protocol::host::HostStatus;
use weave_host_protocol::host::Service;
use weave_host_protocol::threads::ThreadId;
use weave_host_protocol::worktrees::GitLocation;
pub use weave_remote::access::Serve;
pub use weave_remote::tailscale;
pub use weave_remote::websocket::RemoteConfig;

pub use crate::dispatcher::DispatcherSettings;
pub use crate::dispatcher::JoinedKey;
pub use crate::paths::DaemonPaths;
pub use crate::serve_entry::FormerServe;
pub const DEFAULT_DRAIN_TIMEOUT: Duration = Duration::from_secs(300);
pub struct DaemonConfig {
    pub sessions: Option<PathBuf>,

    pub drain_timeout: Duration,

    pub config_file: Option<PathBuf>,

    pub environment: LiveEnvironment,
    pub service: Service,

    pub devices: Option<PathBuf>,

    pub former_serve: Option<FormerServe>,

    pub terminals: Option<Arc<dyn terminals::Owner>>,

    pub screens: Option<screens::ScreenHelper>,

    pub nvim_sockets: Option<PathBuf>,

    pub home: Option<PathBuf>,

    pub projects_root: Option<PathBuf>,

    pub retired: Vec<PathBuf>,

    pub dispatcher: Option<DispatcherSettings>,

    pub ssh: Option<Arc<dyn remotes::SshHosts>>,

    pub git_credentials_socket: Option<PathBuf>,

    pub git_credential_helper: Option<PathBuf>,
}

impl DaemonConfig {
    pub fn in_process(config_file: Option<PathBuf>) -> Self {
        Self {
            sessions: None,
            drain_timeout: DEFAULT_DRAIN_TIMEOUT,
            config_file,
            environment: Environment::process().into(),
            service: Service::InProcess,
            devices: None,
            former_serve: None,
            terminals: None,
            screens: None,
            nvim_sockets: None,
            home: None,
            projects_root: None,
            retired: Vec::new(),
            dispatcher: None,
            ssh: None,
            git_credentials_socket: None,
            git_credential_helper: std::env::current_exe().ok(),
        }
    }

    pub fn persistent(paths: &DaemonPaths, service: Service, environment: LiveEnvironment) -> Self {
        Self {
            sessions: Some(paths.sessions()),
            environment,
            service,
            devices: Some(paths.devices()),
            terminals: terminals::Holders::beside_this_program(paths.terminals())
                .map(|holders| Arc::new(holders) as Arc<dyn terminals::Owner>),
            screens: screens::ScreenHelper::find(),
            nvim_sockets: Some(paths.nvim_sockets()),
            retired: paths.retired(),
            dispatcher: Some(DispatcherSettings::in_dir(paths)),
            git_credentials_socket: Some(paths.git_credentials_socket()),
            ..Self::in_process(None)
        }
    }
}

pub(crate) struct Shared {
    clients: Mutex<usize>,
    operations: Arc<operations::Operations>,
    pub(crate) config: DaemonConfig,

    pub(crate) git: git::Git,
    pub(crate) devices: devices::Devices,

    pub(crate) dispatcher: dispatcher::Joined,

    pub(crate) credentials: credentials::Credentials,

    pub(crate) dotfiles: dotfiles::Dotfiles,

    pub(crate) serve_entry: serve_entry::ServeEntry,
    started_ms: u64,
    pub(crate) next_client: AtomicU64,
    pub(crate) stop: watch::Sender<bool>,

    pub(crate) terminals: Option<Arc<terminals::Terminals>>,

    pub(crate) screens: Option<Arc<screens::Screens>>,

    pub(crate) sessions: sessions::Sessions,

    pub(crate) clones: repos::Clones,
}
impl Shared {
    pub(crate) fn home(&self) -> PathBuf {
        self.config.home.clone().unwrap_or_else(client::home)
    }

    pub(crate) fn projects_root(&self) -> Option<PathBuf> {
        let configured = self.config.projects_root.clone().or_else(|| {
            self.load_config()
                .ok()
                .and_then(|config| config.host.projects_root)
        })?;
        repos::expand_home(&configured, &self.home())
    }

    pub(crate) fn load_config(&self) -> Result<crate::config::Config, Error> {
        crate::config::Config::load(self.config.config_file.as_deref())
            .map(|loaded| loaded.config)
            .map_err(|error| Error::internal_error().data(format!("{error:#}")))
    }

    pub(crate) async fn session_scope(
        &self,
        directory: &Path,
    ) -> Result<(PathBuf, Option<GitLocation>), Error> {
        if !directory.is_absolute() || !directory.is_dir() {
            return Err(Error::invalid_params().data(serde_json::json!(format!(
                "{} isn't a directory",
                directory.display()
            ))));
        }
        Ok(match self.git.locate(directory).await {
            Some(location) => (location.worktree.clone(), Some(location)),
            None => (git::canonical(directory), None),
        })
    }
    pub(crate) fn session_contents(
        &self,
        directory: &Path,
        threads: &[ThreadId],
        terminals: &[String],
    ) -> (Vec<ThreadId>, Vec<String>) {
        let there = threads.to_vec();
        let mut running = self.terminals_in_session(directory, false);
        running.retain(|id| terminals.contains(id));
        (there, running)
    }
    pub(crate) async fn in_directory(
        &self,
        directory: &Path,
        threads: &[ThreadId],
        terminals: &[String],
    ) -> Result<(), Error> {
        if threads
            .iter()
            .any(|id| !weave_host_protocol::threads::is_weave_id(id))
        {
            return Err(Error::invalid_params().data("A Session view needs a native Thread ID"));
        }
        if terminals.is_empty() {
            return Ok(());
        }
        let running = match &self.terminals {
            Some(owner) => {
                owner.ready().await;
                owner.list(directory)
            }
            None => Vec::new(),
        };
        for id in terminals {
            if !running.iter().any(|terminal| &terminal.id == id) {
                return Err(Error::invalid_params().data(format!(
                    "the terminal {id} isn't in {}",
                    directory.display()
                )));
            }
        }
        Ok(())
    }
    pub(crate) async fn close_session(&self, directory: &Path) -> Result<(), Error> {
        let (_, own_terminals) = self.sessions.members(directory).unwrap_or_default();
        let busy: Vec<ThreadId> = Vec::new();
        let (terminals, busy_terminals) = match &self.terminals {
            Some(terminals) => {
                terminals.ready().await;
                let mut listed = terminals.list(directory);
                listed.retain(|terminal| own_terminals.contains(&terminal.id));
                let busy = listed
                    .iter()
                    .filter(|terminal| {
                        terminal
                            .command
                            .as_ref()
                            .is_some_and(|command| command.running)
                    })
                    .map(|terminal| terminal.id.clone())
                    .collect();
                (
                    listed.into_iter().map(|terminal| terminal.id).collect(),
                    busy,
                )
            }
            None => (Vec::new(), Vec::new()),
        };
        if !busy.is_empty() || !busy_terminals.is_empty() {
            return Err(errors::session_busy(&busy, &busy_terminals));
        }
        if let Some(owner) = &self.terminals {
            for id in &terminals {
                let _ = owner.close(id).await;
            }
        }
        Ok(())
    }
    pub(crate) fn started_in_session(
        &self,
        directory: &Path,
        by: &ThreadId,
        thread: Option<&ThreadId>,
        terminal: Option<&str>,
    ) {
        self.sessions.add_started(
            directory,
            by,
            thread,
            terminal,
            &|directory, threads, terminals| self.session_contents(directory, threads, terminals),
        );
    }

    fn terminals_in_session(&self, directory: &Path, busy: bool) -> Vec<String> {
        let Some(terminals) = &self.terminals else {
            return Vec::new();
        };
        terminals
            .list(directory)
            .into_iter()
            .filter(|terminal| {
                !busy
                    || terminal
                        .command
                        .as_ref()
                        .is_some_and(|command| command.running)
            })
            .map(|terminal| terminal.id)
            .collect()
    }
    pub(crate) async fn release(&self, path: &Path) -> Result<Vec<ThreadId>, Error> {
        let busy: Vec<ThreadId> = Vec::new();
        let (terminals, busy_terminals) = match &self.terminals {
            Some(terminals) => {
                terminals.ready().await;
                terminals.inside(path)
            }
            None => (Vec::new(), Vec::new()),
        };
        if !busy.is_empty() || !busy_terminals.is_empty() {
            return Err(errors::worktree_busy(&busy, &busy_terminals));
        }
        if let Some(owner) = &self.terminals {
            for id in &terminals {
                let _ = owner.close(id).await;
            }
        }
        Ok(Vec::new())
    }
    pub(crate) fn status(&self) -> HostStatus {
        HostStatus {
            protocol: PROTOCOL_VERSION,
            version: env!("CARGO_PKG_VERSION").to_owned(),
            pid: std::process::id(),
            started_at: self.started_ms,
            service: self.config.service,
            environment: match self.config.environment.source() {
                crate::environment::Source::LoginShell => EnvironmentSource::LoginShell,
                crate::environment::Source::Process => EnvironmentSource::Process,
            },
            environment_retry: self.config.environment.retrying().map(|retrying| {
                EnvironmentRetry {
                    since: retrying.since_ms,
                    attempts: retrying.attempts,
                    error: retrying.error,
                }
            }),
            threads: Vec::new(),
            serve_entry: self.serve_entry.left(),
            dispatcher: self.dispatcher.status(),
        }
    }
}
#[derive(Clone)]
pub struct Daemon {
    shared: Arc<Shared>,
}

impl Daemon {
    pub fn new(mut config: DaemonConfig) -> Self {
        let (stop, _) = watch::channel(false);
        let devices = devices::Devices::load(config.devices.clone());
        let joined = dispatcher::Joined::load(config.dispatcher.clone());

        let dispatcher_dir = config
            .dispatcher
            .as_ref()
            .and_then(|settings| settings.record.parent().map(Path::to_path_buf));
        let home = config.home.clone().unwrap_or_else(client::home);
        let credentials = credentials::Credentials::load(dispatcher_dir.clone(), home.clone());
        let dotfiles =
            dotfiles::Dotfiles::load(dispatcher_dir.map(|dir| dir.join("dotfiles")), home);
        let nvim_sockets = config.nvim_sockets.clone();
        let terminals = config.terminals.clone().map(|owner| {
            let gone = nvim_sockets
                .map(|dir| Box::new(move |id: &str| nvim::forget(&dir, id)) as terminals::Gone);
            terminals::Terminals::new(owner, gone)
        });
        let screens = config.screens.clone().map(screens::Screens::new);
        let config_sessions = config.sessions.clone();
        for retired in &config.retired {
            match std::fs::remove_file(retired) {
                Ok(()) => {
                    tracing::info!(path = %retired.display(), "removed a peer Host's file: Hosts reach each other through the Dispatcher now");
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => {
                    tracing::warn!(path = %retired.display(), %error, "couldn't remove a peer Host's file");
                }
            }
        }
        Self {
            shared: Arc::new(Shared {
                clients: Mutex::new(0),
                operations: Arc::new(operations::Operations::new()),
                git: git::Git::live(
                    config.environment.clone(),
                    config.ssh.clone().unwrap_or_else(|| {
                        Arc::new(remotes::OpenSsh::new(config.environment.clone()))
                    }),
                ),
                devices,
                dispatcher: joined,
                credentials,
                dotfiles,
                serve_entry: serve_entry::ServeEntry::new(config.former_serve.take()),
                config,
                started_ms: storage::now_ms(),
                next_client: AtomicU64::new(1),
                stop,
                terminals,
                sessions: sessions::Sessions::load(config_sessions).with_screens(screens.clone()),
                screens,
                clones: repos::Clones::default(),
            }),
        }
    }

    pub async fn serve_client(
        &self,
        transport: impl ConnectTo<Host> + 'static,
    ) -> Result<(), Error> {
        client::serve(Arc::clone(&self.shared), transport, false).await
    }

    pub fn connect_in_process(&self) -> Channel {
        let (client, host) = Channel::duplex();
        let this = self.clone();
        tokio::spawn(async move {
            if let Err(error) = this.serve_client(host).await {
                tracing::debug!(%error, "in-process client ended");
            }
        });
        client
    }

    pub fn connect_beside(&self) -> Channel {
        let (client, host) = Channel::duplex();
        let shared = Arc::clone(&self.shared);
        tokio::spawn(async move {
            if let Err(error) = client::serve_beside(shared, host).await {
                tracing::debug!(%error, "a client beside the Host ended");
            }
        });
        client
    }

    pub async fn serve(&self, listener: UnixListener, idle_exit: Option<Duration>) {
        let owner = socket::owner(&listener);
        let mut stop = self.shared.stop.subscribe();
        let mut checks = tokio::time::interval(Duration::from_secs(1));
        let mut idle_since: Option<Instant> = None;
        loop {
            tokio::select! {
                            accepted = listener.accept() => match accepted {
                                Ok((stream, _)) => {
                                    match socket::peer(&stream, owner) {
                                        socket::Peer::Owner => {}
                                        socket::Peer::Other(uid) => {
                                            tracing::warn!(uid, "refused a connection from another user");
                                            continue;
                                        }
                                        socket::Peer::Unknown => {
                                            tracing::debug!("a connection closed before it could be checked");
                                            continue;
                                        }
                                    }
                                    let this = self.clone();
                                    tokio::spawn(async move {
                                        if let Err(error) = client::serve(Arc::clone(&this.shared), socket::transport(stream), true).await {
                                            tracing::debug!(%error, "client connection ended");
                                        }
                                    });
                                }
                                Err(error) => tracing::warn!(%error, "accepting a client failed"),
                            },
                            changed = stop.changed() => {
                                if changed.is_err() || *stop.borrow() {
                                    break;
                                }
            }
            _ = checks.tick(), if idle_exit.is_some() => {
            let quiet = *storage::lock(&self.shared.clients)==0 && !self.shared.dispatcher.is_joined();
                                if !quiet {
                                    idle_since = None;
                                } else if let Some(limit) = idle_exit
                                    && idle_since.get_or_insert_with(Instant::now).elapsed() >= limit
                                {
                                    tracing::info!("idle; exiting");
                                    break;
                                }
                            }
                        }
        }
        self.shutdown().await;
    }

    pub async fn serve_terminal_streams(&self, socket: &Path) -> std::io::Result<()> {
        if self.shared.terminals.is_none() && self.shared.screens.is_none() {
            return Ok(());
        }
        let listener = socket::bind_private(socket)?;
        streams::serve_local(Arc::clone(&self.shared), listener).await;
        let _ = std::fs::remove_file(socket);
        Ok(())
    }

    pub async fn serve_git_credentials(&self, socket: &Path) -> std::io::Result<()> {
        let listener = socket::bind_private(socket)?;
        git_credentials::serve(Arc::clone(&self.shared), listener).await;
        let _ = std::fs::remove_file(socket);
        Ok(())
    }

    pub fn resume_dispatcher(&self) {
        dispatcher::resume(&self.shared);
    }

    pub async fn join_dispatcher(
        &self,
        request: weave_host_protocol::dispatcher::JoinDispatcherRequest,
    ) -> Result<weave_host_protocol::dispatcher::JoinedDispatcher, Error> {
        dispatcher::join(&self.shared, request).await
    }

    pub fn credential_names(&self) -> Vec<String> {
        self.shared.credentials.names()
    }

    pub fn credential_environment(&self, agent: &str) -> BTreeMap<String, String> {
        self.shared
            .credentials
            .environment(agent, storage::now_ms())
    }

    pub fn git_credential(&self, host: &str, path: &str) -> Option<(String, String)> {
        self.shared
            .credentials
            .git_for(host, path, storage::now_ms())
    }

    pub fn git_credential_at(
        &self,
        host: &str,
        path: &str,
        now_ms: weave_host_protocol::Timestamp,
    ) -> Option<(String, String)> {
        self.shared.credentials.git_for(host, path, now_ms)
    }

    pub fn dispatcher(&self) -> Option<weave_host_protocol::dispatcher::JoinedDispatcher> {
        self.shared.dispatcher.status()
    }

    pub async fn remove_serve_entry(&self) {
        self.shared.serve_entry.remove(&self.shared.devices).await;
    }

    pub fn stop(&self) {
        let _ = self.shared.stop.send(true);
    }
    pub async fn drain(&self) -> usize {
        0
    }
    pub async fn shutdown(&self) {
        dispatcher::stop(&self.shared);
        self.shared.operations.shutdown().await;
        if let Some(screens) = &self.shared.screens {
            screens.shutdown().await;
        }
    }
    pub fn status(&self) -> HostStatus {
        self.shared.status()
    }
}

pub fn own_id(paths: &DaemonPaths) -> Option<String> {
    let bytes = std::fs::read(paths.devices()).ok()?;
    let value: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    value
        .get("hostId")?
        .as_str()
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
}

pub fn known_as(paths: &DaemonPaths) -> Vec<String> {
    let read = |path: PathBuf, field: &str| {
        let bytes = std::fs::read(path).ok()?;
        let value: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
        value.get(field)?.as_str().map(str::to_owned)
    };
    [
        read(paths.devices(), "hostId"),
        read(paths.dispatcher(), "hostName"),
    ]
    .into_iter()
    .flatten()
    .filter(|known| !known.is_empty())
    .collect()
}
