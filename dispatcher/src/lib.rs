//! The Dispatcher (`weave dispatcher`, ADR 0027): the person's program, apart from their Hosts,
//! that keeps triggers and Bots and starts their work on the Hosts. Hosts join it and keep a
//! connection open to it (ADR 0030), over which it is a client of each Host with the `service`
//! role, never a peer and never a Host itself; it runs no agents. Hosts work on without it.
//!
//! - [`store`]: its state in SQLite: the Hosts that joined it and the work written down for
//!   them ([`Delivery`]).
//! - [`joins`]: Hosts joining with a code, and proving their keys on each connection after.
//! - [`link`]: each Host's connection, once it has proved itself, over which the Dispatcher
//!   watches its threads and sends it the work written down for it.
//! - [`scheduler`]: schedules (WVE-145), whose occurrences start headless turns at their times.
//! - [`calls`] and [`follows`]: the calls Hosts' agents make to the person's other Hosts
//!   (ADR 0029), which the Dispatcher sends there, and the turns they began, which it follows
//!   and reports on to the calling thread.
//! - [`projects`]: the person's Projects (ADR 0031, WVE-189), each with at most one location on
//!   each Host.
//! - [`bots`]: the person's Bots (ADR 0028, WVE-118), whose work goes on in ordinary threads on
//!   one Host each, and their new threads; and [`tools`], the service tools the Dispatcher
//!   declares on each Host (WVE-171), with which a Bot's thread asks to be woken, manages its
//!   own schedules and makes another Bot (WVE-178).
//! - [`api`]: what the `weave` CLI asks over its socket ([`socket`]), and over its WebSocket
//!   from the person's other devices once one pairs ([`devices`], WVE-176), which
//!   `weave-remote` serves as it does the Host's.
//! - [`client`]: the CLI's end of that.
//!
//! Work reaches a Host once: it is written down before it's sent, under a request key, and
//! sent again on every connection until the Host takes it, which the Host's request keys make
//! safe after a dropped connection, a Host restart or the Dispatcher's own. The specification
//! is `docs/specs/wve-175-dispatcher.md`.

mod api;
mod authority;
mod bots;
mod calls;
mod carry;
pub mod client;
pub mod credentials;
mod devices;
mod dotfiles;
mod durable;
mod edge;
mod failures;
mod follows;
mod github;
mod inbox;
pub mod ingress;
mod joins;
mod link;
pub mod machines;
pub mod paths;
mod projects;
mod push;
mod renewer;
mod scheduler;
pub mod signins;
pub mod socket;
mod store;
mod tools;
mod triggers;

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::MutexGuard;
use std::time::Duration;

use agent_client_protocol::Error;
use tokio::net::UnixListener;
use tokio::sync::Notify;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;
use weave_host_client::HostHandle;
use weave_host_client::remote::DeviceKey;
use weave_host_protocol::dispatcher::AddBotRequest;
use weave_host_protocol::dispatcher::AddBotResponse;
use weave_host_protocol::dispatcher::AddProjectRequest;
use weave_host_protocol::dispatcher::AddScheduleRequest;
use weave_host_protocol::dispatcher::Bot;
use weave_host_protocol::dispatcher::Credential;
use weave_host_protocol::dispatcher::CredentialKind;
use weave_host_protocol::dispatcher::CredentialsStatus;
use weave_host_protocol::dispatcher::DispatcherHost;
use weave_host_protocol::dispatcher::DispatcherStatus;
use weave_host_protocol::dispatcher::DotfilesStatus;
use weave_host_protocol::dispatcher::Occurrence;
use weave_host_protocol::dispatcher::OfferHostResponse;
use weave_host_protocol::dispatcher::Overlap;
use weave_host_protocol::dispatcher::Project;
use weave_host_protocol::dispatcher::Reachability;
use weave_host_protocol::dispatcher::Schedule;
use weave_host_protocol::dispatcher::ScheduledRun;
use weave_host_protocol::dispatcher::SendToBotRequest;
use weave_host_protocol::dispatcher::SentToBot;
use weave_host_protocol::dispatcher::SetDotfilesRequest;
use weave_host_protocol::dispatcher::UpdateBotRequest;
use weave_host_protocol::dispatcher::UpdateProjectRequest;
use weave_host_protocol::dotfiles::DotfilesMode;
use weave_host_protocol::hello::ClientInfo;
use weave_host_protocol::threads::ThreadId;
use weave_host_protocol::threads::ThreadListing;
use weave_host_protocol::websocket::CLOSE_REVOKED;
use weave_remote::access::Remote;
use weave_remote::access::RemoteSettings;

use crate::link::Link;
use crate::link::Seen;
pub use crate::paths::DispatcherPaths;
pub use crate::scheduler::Clock;
use crate::scheduler::Plan;
pub use crate::scheduler::SystemClock;
pub use crate::store::BotPrompt;
pub use crate::store::Delivery;
pub use crate::store::DeliveryState;
use crate::store::Fired;
use crate::store::Store;
use crate::store::StoredBot;
use crate::store::StoredHost;
use crate::store::StoredSchedule;
pub use crate::store::Work;

/// How long a Host has to answer the Dispatcher's hello on the connection it opened.
pub const DEFAULT_REACH_TIMEOUT: Duration = Duration::from_secs(10);

/// The loopback address the Dispatcher's WebSocket listens on for the person's devices and
/// Hosts; its Tailscale Serve entry is on HTTPS port 7342. (Hosts listened on 7341 until devices
/// reached them through the Dispatcher, WVE-197.)
pub const DEFAULT_LISTEN: &str = "127.0.0.1:7342";

/// The client name the Dispatcher says hello to Hosts with.
const CLIENT_NAME: &str = "weave-dispatcher";

pub struct DispatcherConfig {
    pub paths: DispatcherPaths,
    /// What it calls itself to the Hosts that join it: "Dispatcher on <computer>" by default.
    pub name: String,
    /// Keep its key in the Secure Enclave where there is one; tests keep it in the file.
    pub secure_enclave: bool,
    pub reach_timeout: Duration,
    /// The clock schedules run by.
    pub clock: Arc<dyn Clock>,
    /// How it serves the person's devices once one pairs ([`DEFAULT_LISTEN`] and its own
    /// Tailscale Serve entry, as `weave dispatcher run` gives it); none serves only the socket.
    pub remote: Option<RemoteSettings>,
    /// What making the credentials' key from a new passphrase costs (ADR 0036); tests make it
    /// cheap.
    pub credential_cost: credentials::KdfCost,
    /// Only the systemd service takes restart state from its manager.
    pub restart_store: Option<credentials::RestartStore>,
    /// How the Dispatcher renews sign-ins by running the vendors' programs (ADR 0036); tests
    /// swap in a fake.
    pub renewer: Arc<dyn signins::Renewer>,
    /// Cloud machine provider and Tailscale auth key minter (ADR 0036, WVE-238); tests swap in
    /// a fake.
    pub machines: Arc<dyn machines::MachineBackend>,
    /// How often `machines/launch` polls for the new Host to connect; tests shorten it.
    pub machine_poll: Duration,
}

impl DispatcherConfig {
    pub fn new(paths: DispatcherPaths) -> Self {
        let renewer = Arc::new(signins::VendorRenewer::new(
            paths.dir.join("renew"),
            Arc::new(|| std::env::vars().collect()),
        ));
        Self {
            paths,
            name: format!("Dispatcher on {}", computer_name()),
            secure_enclave: true,
            reach_timeout: DEFAULT_REACH_TIMEOUT,
            clock: Arc::new(SystemClock),
            remote: None,
            credential_cost: credentials::KdfCost::default(),
            restart_store: None,
            renewer,
            machines: Arc::new(machines::LiveBackend),
            machine_poll: machines::DEFAULT_POLL,
        }
    }

    /// Use `environment`, as it is each time, when running vendor programs to renew sign-ins:
    /// the login shell's, which the Dispatcher started as a service keeps trying to capture
    /// when it couldn't at startup (WVE-244).
    pub fn with_environment(
        mut self,
        environment: impl Fn() -> std::collections::BTreeMap<String, String> + Send + Sync + 'static,
    ) -> Self {
        self.renewer = Arc::new(signins::VendorRenewer::new(
            self.paths.dir.join("renew"),
            Arc::new(environment),
        ));
        self
    }
}

/// A running Dispatcher. Clones share it.
#[derive(Clone)]
pub struct Dispatcher {
    shared: Arc<Shared>,
}

pub(crate) struct Shared {
    pub(crate) config: DispatcherConfig,
    pub(crate) store: Store,
    pub(crate) key: DeviceKey,
    /// Its own id, which its paired devices know it by.
    pub(crate) id: String,
    /// The WebSocket the person's devices reach it on, while one is paired.
    pub(crate) remote: Remote,
    pub(crate) devices: devices::Devices,
    /// The codes Hosts join with.
    pub(crate) joins: joins::Joins,
    /// The person's devices' connections carried to their Hosts (WVE-195).
    pub(crate) carries: carry::Carries,
    /// Connections that proved a joined Host's key at hello, by Host: the CLI on its computer
    /// (WVE-260). Removing the Host closes them.
    pub(crate) host_clients: Mutex<weave_remote::pairing::Connections>,
    /// The next number for a connection to its API.
    pub(crate) next_connection: std::sync::atomic::AtomicU64,
    started_at: u64,
    /// Cancelled when it stops: every link closes, and schedules stop.
    pub(crate) stop: CancellationToken,
    /// Each Host's connection, once it has connected since the Dispatcher started.
    pub(crate) links: Mutex<HashMap<String, Link>>,
    /// Rung when a schedule is added, changed or removed.
    schedules_changed: Notify,
    native_changed: Notify,
    /// The API's connections watching the Bots (`bots/watch`).
    pub(crate) bot_watchers: bots::Watchers,
    pub(crate) inbox_watchers: inbox::Watchers,
    pub(crate) webhook_slots: tokio::sync::Semaphore,
    /// The key to the person's credentials, while it is unlocked (ADR 0036).
    pub(crate) credentials: credentials::Credentials,
    /// Rung when credentials are unlocked, locked, set, renewed or removed.
    pub(crate) credentials_changed: Notify,
    /// Serializes sign-in renewals so two never race on a vendor's rotating refresh token.
    pub(crate) renewing: tokio::sync::Mutex<()>,
    /// Per-credential renewal retry backoff.
    pub(crate) renew_backoffs: renewer::Backoffs,
    /// Dotfiles git mirror and per-Host sync serialization (ADR 0037).
    pub(crate) dotfiles: dotfiles::Dotfiles,
    /// In-flight `projects/clone` operations routed to Hosts (WVE-217).
    pub(crate) project_clones: projects::ProjectClones,
    /// Rung when dotfiles settings change or credentials unlock.
    pub(crate) dotfiles_changed: Notify,
    push: push::Provider,
    push_task: Mutex<Option<JoinHandle<()>>>,
    scheduler: Mutex<Option<JoinHandle<()>>>,
    renewer_task: Mutex<Option<JoinHandle<()>>>,
    dotfiles_task: Mutex<Option<JoinHandle<()>>>,
    github_task: Mutex<Option<JoinHandle<()>>>,
    edge_task: Mutex<Option<JoinHandle<()>>>,
    durable: Vec<durable::Grant>,
    durable_changed: Notify,
    durable_task: Mutex<Option<JoinHandle<()>>>,
    edge: edge::Collector,
}

impl Dispatcher {
    /// Open the database and key in `config.paths`, making them if there are none. Hosts that
    /// joined it connect to it once it serves.
    pub fn open(mut config: DispatcherConfig) -> Result<Self, String> {
        config
            .paths
            .prepare()
            .map_err(|error| format!("creating {}: {error}", config.paths.dir.display()))?;
        let store = Store::open(&config.paths.database())?;
        let key = DeviceKey::kept(&config.paths.key(), config.secure_enclave)?;
        let id = store.identity()?;
        let remote = Remote::new("Dispatcher", config.remote.clone());
        let credentials = credentials::Credentials::open(&store, config.restart_store.take());
        let shared = Arc::new(Shared {
            durable: durable::configured(&config.paths.dir),
            durable_changed: Notify::new(),
            config,
            store,
            key,
            id,
            remote,
            devices: devices::Devices::default(),
            joins: joins::Joins::default(),
            carries: carry::Carries::default(),
            host_clients: Mutex::default(),
            next_connection: std::sync::atomic::AtomicU64::new(1),
            started_at: now_ms(),
            stop: CancellationToken::new(),
            links: Mutex::new(HashMap::new()),
            schedules_changed: Notify::new(),
            native_changed: Notify::new(),
            bot_watchers: bots::Watchers::default(),
            inbox_watchers: inbox::Watchers::default(),
            webhook_slots: tokio::sync::Semaphore::new(16),
            credentials,
            credentials_changed: Notify::new(),
            renewing: tokio::sync::Mutex::new(()),
            renew_backoffs: renewer::Backoffs::default(),
            dotfiles: dotfiles::Dotfiles::default(),
            project_clones: projects::ProjectClones::default(),
            dotfiles_changed: Notify::new(),
            push: push::Provider::default(),
            push_task: Mutex::new(None),
            scheduler: Mutex::new(None),
            renewer_task: Mutex::new(None),
            dotfiles_task: Mutex::new(None),
            github_task: Mutex::new(None),
            edge_task: Mutex::new(None),
            durable_task: Mutex::new(None),
            edge: edge::Collector::default(),
        });
        *lock(&shared.push_task) = Some(tokio::spawn(push::run(Arc::clone(&shared))));
        let scheduler = tokio::spawn(scheduler::run(Arc::clone(&shared)));
        *lock(&shared.scheduler) = Some(scheduler);
        let renewer_task = tokio::spawn(renewer::run(Arc::clone(&shared)));
        *lock(&shared.renewer_task) = Some(renewer_task);
        let dotfiles_task = tokio::spawn(dotfiles::run(Arc::clone(&shared)));
        *lock(&shared.dotfiles_task) = Some(dotfiles_task);
        *lock(&shared.edge_task) = Some(tokio::spawn(edge::run(Arc::clone(&shared))));
        *lock(&shared.durable_task) = durable::start(&shared);
        *lock(&shared.github_task) = Some(tokio::spawn(github::run(Arc::clone(&shared))));
        Ok(Self { shared })
    }

    /// Answer the CLI on `listener` until the Dispatcher stops, Hosts on this computer on the
    /// socket beside it, and the person's devices and other Hosts on its WebSocket while one is
    /// paired or joined.
    pub async fn serve(&self, listener: UnixListener) {
        match socket::listen_hosts(&self.shared.config.paths) {
            Ok(hosts) => {
                tokio::spawn(joins::serve_socket(Arc::clone(&self.shared), hosts));
            }
            Err(error) => {
                tracing::error!(%error, "Hosts on this computer can't connect to the Dispatcher");
            }
        }
        api::resume_remote(&self.shared).await;
        api::serve(Arc::clone(&self.shared), listener).await;
    }

    /// Stop: close every Host's connection. Work written down stays for the next start.
    pub async fn stop(&self) {
        self.shared.stop.cancel();
        let push_task = lock(&self.shared.push_task).take();
        if let Some(task) = push_task {
            let _ = task.await;
        }
        let scheduler = lock(&self.shared.scheduler).take();
        if let Some(scheduler) = scheduler {
            let _ = scheduler.await;
        }
        let renewer_task = lock(&self.shared.renewer_task).take();
        if let Some(renewer_task) = renewer_task {
            let _ = renewer_task.await;
        }
        let edge_task = lock(&self.shared.edge_task).take();
        if let Some(task) = edge_task {
            let _ = task.await;
        }
        let durable_task = lock(&self.shared.durable_task).take();
        if let Some(task) = durable_task {
            let _ = task.await;
        }
        let github_task = lock(&self.shared.github_task).take();
        if let Some(task) = github_task {
            let _ = task.await;
        }
        let dotfiles_task = lock(&self.shared.dotfiles_task).take();
        if let Some(dotfiles_task) = dotfiles_task {
            let _ = dotfiles_task.await;
        }
        let links: Vec<Link> = lock(&self.shared.links)
            .drain()
            .map(|(_, link)| link)
            .collect();
        for link in links {
            link.stopped().await;
        }
    }

    pub fn status(&self) -> Result<DispatcherStatus, Error> {
        self.shared.status()
    }

    /// The Hosts that joined it, and how each stands.
    pub fn hosts(&self) -> Result<Vec<DispatcherHost>, Error> {
        self.shared.hosts()
    }

    /// Whether it can read the credentials it keeps, and how many there are (ADR 0036).
    pub fn credentials_status(&self) -> Result<CredentialsStatus, Error> {
        self.shared.credentials.status(&self.shared.store)
    }

    /// Open the credentials with the person's passphrase, or with `create` set it.
    pub async fn unlock_credentials(
        &self,
        passphrase: String,
        create: bool,
    ) -> Result<CredentialsStatus, Error> {
        self.shared
            .unlock_credentials(passphrase, create, false)
            .await
    }

    /// Forget the key to the credentials.
    pub fn lock_credentials(&self) -> Result<CredentialsStatus, Error> {
        self.shared.lock_credentials()
    }

    /// The credentials it keeps, without their values.
    pub fn credentials(&self) -> Result<Vec<Credential>, Error> {
        credentials::Credentials::list(&self.shared.store)
    }

    /// Keep a credential, in place of one of that name.
    pub fn set_credential(
        &self,
        name: &str,
        kind: CredentialKind,
        agent: Option<&str>,
        value: &str,
    ) -> Result<Credential, Error> {
        self.shared.set_credential(name, kind, agent, value)
    }

    pub fn remove_credential(&self, name: &str) -> Result<(), Error> {
        self.shared.remove_credential(name)
    }

    /// Renew a sign-in now by running its vendor's program, save it, and sync connected Hosts.
    pub async fn renew_credential(&self, name: &str) -> Result<Credential, Error> {
        self.shared.renew_credential(name).await
    }

    /// Current dotfiles configuration and per-Host sync status (ADR 0037).
    pub fn dotfiles_status(&self) -> Result<DotfilesStatus, Error> {
        self.shared.dotfiles_status()
    }

    /// Configure the dotfiles repository, fetch immediately, and sync connected Hosts.
    pub async fn set_dotfiles(&self, request: SetDotfilesRequest) -> Result<DotfilesStatus, Error> {
        self.shared.set_dotfiles(request).await
    }

    /// Clear the dotfiles configuration and unlink weave-managed symlinks on synced Hosts.
    pub async fn clear_dotfiles(&self) -> Result<DotfilesStatus, Error> {
        self.shared.clear_dotfiles().await
    }

    /// Fetch the dotfiles repository immediately and sync all connected Hosts.
    pub async fn sync_dotfiles(&self) -> Result<DotfilesStatus, Error> {
        self.shared.sync_dotfiles_now().await
    }

    /// Override one Host's dotfiles mode and sync it if connected.
    pub async fn set_dotfiles_host(
        &self,
        host: &str,
        mode: DotfilesMode,
    ) -> Result<DotfilesStatus, Error> {
        self.shared.set_dotfiles_host(host, mode).await
    }

    /// A credential's kind and value, as a Host is given it: for this process only, never
    /// answered to a client.
    pub fn credential_value(
        &self,
        name: &str,
    ) -> Result<Option<(CredentialKind, zeroize::Zeroizing<String>)>, Error> {
        self.shared.credentials.value(&self.shared.store, name)
    }

    /// A code a Host joins with, and where it connects: the WebSocket, turned on if it isn't,
    /// or for a Host on this computer (`here`) the socket beside the Dispatcher's own.
    pub async fn offer_host(&self, here: bool) -> Result<OfferHostResponse, Error> {
        api::offer_host(&self.shared, here).await
    }

    /// Forget the Host `host` names, by id or name, and the work written down for it.
    pub async fn remove_host(&self, host: &str) -> Result<(), Error> {
        self.shared.remove_host(host, None).await
    }

    /// Non-secret cloud machine settings (ADR 0036).
    pub fn machine_settings(
        &self,
    ) -> Result<weave_host_protocol::dispatcher::MachineSettings, Error> {
        self.shared.machine_settings()
    }

    /// Update the non-secret cloud machine settings.
    pub fn update_machine_settings(
        &self,
        request: &weave_host_protocol::dispatcher::UpdateMachineSettingsRequest,
    ) -> Result<weave_host_protocol::dispatcher::MachineSettings, Error> {
        self.shared.update_machine_settings(request)
    }

    /// Cloud machines weave made in the configured Fly app.
    pub async fn list_machines(
        &self,
    ) -> Result<Vec<weave_host_protocol::dispatcher::CloudMachine>, Error> {
        self.shared.list_machines().await
    }

    /// Launch a cloud machine using the Dispatcher's stored credentials and wait for its Host
    /// to join.
    pub async fn launch_machine(
        &self,
        request: weave_host_protocol::dispatcher::LaunchMachineRequest,
    ) -> Result<weave_host_protocol::dispatcher::LaunchMachineResponse, Error> {
        self.shared.launch_machine(request).await
    }

    /// Update a cloud machine weave made to a new image in place and wait for its Host to
    /// reconnect.
    pub async fn update_machine(
        &self,
        request: weave_host_protocol::dispatcher::UpdateMachineRequest,
    ) -> Result<weave_host_protocol::dispatcher::UpdateMachineResponse, Error> {
        self.shared.update_machine(request).await
    }

    /// Destroy a cloud machine weave made and remove its Host from the Dispatcher.
    pub async fn destroy_machine(
        &self,
        machine: &str,
    ) -> Result<weave_host_protocol::dispatcher::DestroyMachineResponse, Error> {
        self.shared.destroy_machine(machine).await
    }

    /// Write `work` down for `host_id` and send it as soon as the Host is connected.
    pub fn deliver(&self, host_id: &str, work: Work) -> Result<Delivery, Error> {
        if matches!(work, Work::Native { .. }) {
            return Err(invalid("Native work must come from a trigger"));
        }
        let delivery = self
            .shared
            .store
            .add_delivery(host_id, work)
            .map_err(internal)?;
        if let Some(link) = lock(&self.shared.links).get(host_id) {
            link.wake();
        }
        Ok(delivery)
    }

    /// The delivery `id`, as it stands.
    pub fn delivery(&self, id: &str) -> Result<Option<Delivery>, Error> {
        self.shared.store.delivery(id).map_err(internal)
    }

    pub fn schedules(&self) -> Result<Vec<Schedule>, Error> {
        self.shared.schedules(None)
    }

    pub fn add_schedule(&self, request: AddScheduleRequest) -> Result<Schedule, Error> {
        self.shared.add_schedule(request)
    }

    /// Forget the schedule `by` names, by id or name, and its occurrences.
    pub fn remove_schedule(&self, by: &str) -> Result<(), Error> {
        self.shared.remove_schedule(by)
    }

    pub fn pause_schedule(&self, by: &str) -> Result<Schedule, Error> {
        self.shared.pause_schedule(by)
    }

    pub fn resume_schedule(&self, by: &str) -> Result<Schedule, Error> {
        self.shared.resume_schedule(by)
    }

    /// Run the schedule `by` names now, as an occurrence of its own.
    pub fn run_schedule(&self, by: &str) -> Result<Occurrence, Error> {
        self.shared.run_schedule(by)
    }

    /// The latest occurrences, of the schedule `by` names or of all, newest first.
    pub fn occurrences(
        &self,
        by: Option<&str>,
        limit: Option<u32>,
    ) -> Result<Vec<Occurrence>, Error> {
        self.shared.occurrences(by, limit)
    }

    /// The person's Projects, by name.
    pub fn projects(&self) -> Result<Vec<Project>, Error> {
        self.shared.projects()
    }

    pub fn add_project(&self, request: AddProjectRequest) -> Result<Project, Error> {
        self.shared.add_project(request)
    }

    pub fn update_project(&self, request: UpdateProjectRequest) -> Result<Project, Error> {
        self.shared.update_project(request)
    }

    /// Forget the Project `by` names, by id or name, and its locations.
    pub fn remove_project(&self, by: &str) -> Result<(), Error> {
        self.shared.remove_project(by)
    }

    /// The person's Bots, by name.
    pub fn bots(&self) -> Result<Vec<Bot>, Error> {
        self.shared.bots()
    }

    /// The Bot `by` names, by id or name, ignoring case.
    pub fn bot(&self, by: &str) -> Result<Bot, Error> {
        self.shared.bot(by)
    }

    /// Add a Bot, once its Host has made its home.
    pub async fn add_bot(&self, request: AddBotRequest) -> Result<AddBotResponse, Error> {
        self.shared.add_bot(request, None).await
    }

    /// Add a Bot as `bots/add` does, made by the Bot `creator` names, by id or name, as a Bot's
    /// own tools add one (WVE-178).
    pub async fn add_bot_made_by(
        &self,
        request: AddBotRequest,
        creator: &str,
    ) -> Result<AddBotResponse, Error> {
        self.shared.add_bot(request, Some(creator)).await
    }

    pub fn update_bot(&self, request: UpdateBotRequest) -> Result<Bot, Error> {
        self.shared.update_bot(request)
    }

    /// Forget the Bot `by` names, its schedules and the prompts waiting for it.
    pub fn remove_bot(&self, by: &str) -> Result<(), Error> {
        self.shared.remove_bot(by)
    }

    /// Write a prompt down for a Bot, and send it as soon as its Host can take it.
    pub fn send_to_bot(&self, request: SendToBotRequest) -> Result<SentToBot, Error> {
        self.shared.send_to_bot(request)
    }

    /// Begin the Bot `by` names' new thread.
    pub fn new_bot_thread(&self, by: &str) -> Result<Bot, Error> {
        self.shared.new_bot_thread(by)
    }

    /// The threads on `host_id` as the Dispatcher last saw them, while it is connected there.
    pub fn threads(&self, host_id: &str) -> Vec<ThreadListing> {
        lock(&self.shared.links)
            .get(host_id)
            .map(Link::threads)
            .unwrap_or_default()
    }
}

impl Shared {
    /// Open the credentials with `passphrase`, off the async threads: making the key from it
    /// is meant to be slow.
    pub(crate) async fn unlock_credentials(
        self: &Arc<Self>,
        passphrase: String,
        create: bool,
        remember: bool,
    ) -> Result<CredentialsStatus, Error> {
        let generation = self.credentials.generation();
        let shared = Arc::clone(self);
        let passphrase = zeroize::Zeroizing::new(passphrase);
        tokio::task::spawn_blocking(move || {
            shared.credentials.unlock(
                &shared.store,
                &passphrase,
                create,
                shared.config.credential_cost,
                remember,
                generation,
            )
        })
        .await
        .map_err(|error| internal(format!("unlocking the credentials: {error}")))?
        .inspect(|_| {
            self.renew_backoffs.clear_all();
            self.sync_credentials();
            self.push.wake.notify_one();
            self.credentials_changed.notify_one();
            self.dotfiles_changed.notify_one();
            self.edge.changed.notify_one();
        })
    }

    pub(crate) fn lock_credentials(&self) -> Result<CredentialsStatus, Error> {
        let status = self.credentials.lock(&self.store);
        self.push.clear();
        self.edge.changed.notify_one();
        self.credentials_changed.notify_one();
        status
    }

    /// Keep a credential, and give the Hosts what they hold again.
    pub(crate) fn set_credential(
        self: &Arc<Self>,
        name: &str,
        kind: CredentialKind,
        agent: Option<&str>,
        value: &str,
    ) -> Result<Credential, Error> {
        let kept = self
            .credentials
            .set(&self.store, name, kind, agent, value)?;
        self.renew_backoffs.clear(&kept.name);
        self.sync_credentials();
        self.credentials_changed.notify_one();
        Ok(kept)
    }

    /// Forget a credential, and have the Hosts drop it.
    pub(crate) fn remove_credential(self: &Arc<Self>, name: &str) -> Result<(), Error> {
        credentials::Credentials::remove(&self.store, name)?;
        self.renew_backoffs.clear(name);
        self.sync_credentials();
        self.credentials_changed.notify_one();
        Ok(())
    }

    /// Renew a sign-in now by running its vendor's program, save it, and sync connected Hosts.
    pub(crate) async fn renew_credential(
        self: &Arc<Self>,
        name: &str,
    ) -> Result<Credential, Error> {
        renewer::renew_one(self, name).await
    }

    /// Give every connected Host the credentials it is to hold, in place of those it held
    /// (`credentials/sync`). Nothing is sent while locked: Hosts keep what they have.
    pub(crate) fn sync_credentials(self: &Arc<Self>) {
        let handles: Vec<(String, HostHandle)> = lock(&self.links)
            .iter()
            .filter_map(|(host_id, link)| Some((host_id.clone(), link.seen().handle?)))
            .collect();
        for (host_id, handle) in handles {
            let shared = Arc::clone(self);
            tokio::spawn(async move { shared.sync_credentials_to(&host_id, &handle).await });
        }
    }

    /// [`Self::sync_credentials`], for one Host, as its link does when it connects.
    pub(crate) async fn sync_credentials_to(&self, host_id: &str, handle: &HostHandle) {
        let takes = handle
            .hello()
            .features
            .iter()
            .any(|feature| feature == weave_host_protocol::credentials::FEATURE);
        if !takes {
            return;
        }
        let now = self.config.clock.now();
        let credentials = match self.credentials.for_host(&self.store, host_id, now) {
            Ok(Some(credentials)) => credentials,
            Ok(None) => return,
            Err(error) => {
                tracing::warn!(host = %host_id, error = %error.message, "couldn't read the credentials to give a Host");
                return;
            }
        };
        let sent = handle
            .send(weave_host_protocol::credentials::SyncCredentialsRequest { credentials })
            .await;
        if let Err(error) = sent {
            tracing::warn!(host = %host_id, error = %error.message, "a Host didn't take its credentials");
        }
    }

    /// Send `host_id` the work written down for it, if it's connected.
    pub(crate) fn wake(&self, host_id: &str) {
        if let Some(link) = lock(&self.links).get(host_id) {
            link.wake();
        }
    }

    /// The connection to `host_id`, while there's one.
    pub(crate) fn handle(&self, host_id: &str) -> Option<HostHandle> {
        lock(&self.links).get(host_id)?.seen().handle
    }

    /// Whether the Dispatcher is connected to `host_id` now.
    pub(crate) fn connected(&self, host_id: &str) -> bool {
        lock(&self.links).get(host_id).is_some_and(Link::connected)
    }

    /// How the link to `host_id` stands.
    pub(crate) fn seen(&self, host_id: &str) -> Seen {
        lock(&self.links)
            .get(host_id)
            .map(Link::seen)
            .unwrap_or_default()
    }

    /// The thread `thread_id` on `host_id` as the Dispatcher last saw it.
    pub(crate) fn thread(&self, host_id: &str, thread_id: &ThreadId) -> Option<ThreadListing> {
        lock(&self.links).get(host_id)?.listing(thread_id)
    }

    /// The Hosts the Dispatcher is paired with, as `hosts/list` gives them.
    pub(crate) fn listed_hosts(&self) -> Result<Vec<DispatcherHost>, Error> {
        self.hosts()
    }

    /// The Host `by` names, by id or else by name.
    fn resolve_host(&self, by: &str) -> Result<StoredHost, Error> {
        let stored = self.store.hosts().map_err(internal)?;
        stored
            .iter()
            .find(|stored| stored.host_id == by)
            .or_else(|| {
                stored
                    .iter()
                    .find(|stored| stored.name.eq_ignore_ascii_case(by))
            })
            .cloned()
            .ok_or_else(|| invalid(format!("no Host called {by} has joined the Dispatcher")))
    }

    fn resolve_schedule(&self, by: &str) -> Result<StoredSchedule, Error> {
        self.store
            .find_schedule(by)
            .map_err(internal)?
            .ok_or_else(|| invalid(format!("there's no schedule {by}")))
    }

    /// The schedules, or only those that prompt the Bot `bot` names, by id or name.
    fn schedules(&self, bot: Option<&str>) -> Result<Vec<Schedule>, Error> {
        let bot_id = match bot {
            Some(by) => Some(self.find_bot(by)?.id),
            None => None,
        };
        let schedules = self.store.schedules().map_err(internal)?;
        let hosts = self.store.hosts().map_err(internal)?;
        let bots = self.store.bots().map_err(internal)?;
        let now = self.config.clock.now();
        schedules
            .into_iter()
            .filter(|schedule| bot_id.is_none() || schedule.bot_id == bot_id)
            .map(|schedule| self.listing(schedule, &hosts, &bots, now))
            .collect()
    }

    fn schedule(&self, id: &str) -> Result<Schedule, Error> {
        let schedule = self.resolve_schedule(id)?;
        let hosts = self.store.hosts().map_err(internal)?;
        let bots = self.store.bots().map_err(internal)?;
        self.listing(schedule, &hosts, &bots, self.config.clock.now())
    }

    /// `schedule` as the API gives it: a Bot's with the Bot's agent, home, policy, mode and
    /// thread as they are now.
    fn listing(
        &self,
        mut schedule: StoredSchedule,
        hosts: &[StoredHost],
        bots: &[StoredBot],
        now: u64,
    ) -> Result<Schedule, Error> {
        let next_at = match &schedule.paused {
            Some(_) => None,
            None => Plan::of(&schedule)
                .ok()
                .and_then(|plan| plan.next_after(now).map(|at| (at, plan.describe(at)))),
        };
        let bot = schedule
            .bot_id
            .as_ref()
            .and_then(|bot_id| bots.iter().find(|bot| bot.id == *bot_id));
        if let Some(bot) = bot
            && let ScheduledRun::Host(run) = &schedule.run
        {
            schedule.host_id.clone_from(&bot.host_id);
            schedule.run = ScheduledRun::Host(weave_host_protocol::dispatcher::HostRun {
                agent_id: bot.agent_id.clone(),
                cwd: bot.home.clone(),
                prompt: run.prompt.clone(),
                policy: bot.policy.clone(),
                mode: bot.mode.clone(),
                thread: bot.thread.clone().map(ThreadId::new),
            });
        }
        let last = self
            .store
            .occurrences(Some(&schedule.id), 1)
            .map_err(internal)?
            .into_iter()
            .next();
        Ok(Schedule {
            host_name: hosts
                .iter()
                .find(|host| host.host_id == schedule.host_id)
                .map(|host| host.name.clone())
                .unwrap_or_default(),
            bot_name: match &schedule.run {
                ScheduledRun::Native { bot, .. } => bot.clone(),
                ScheduledRun::Host(_) => bot.map(|bot| bot.name.clone()),
            },
            wake_up: schedule.wake_call.is_some(),
            id: schedule.id,
            name: schedule.name,
            cron: schedule.cron,
            at: schedule.at,
            zone: schedule.zone,
            host_id: schedule.host_id,
            bot_id: schedule.bot_id,
            run: schedule.run,
            missed: schedule.missed,
            overlap: schedule.overlap,
            created_at: schedule.created_at,
            paused: schedule.paused,
            failures: schedule.failures,
            next_at: next_at.as_ref().map(|(at, _)| *at),
            next: next_at.map(|(_, words)| words),
            last,
        })
    }

    fn add_schedule(&self, request: AddScheduleRequest) -> Result<Schedule, Error> {
        // The synchronous embedding API cannot check a remote authority.
        if self.directory().is_some() || request.host.is_none() && request.thread.is_some() {
            return Err(invalid("Use schedules/add for native submissions"));
        }
        let schedule = self.new_schedule(request)?;
        self.save_schedule(schedule)
    }

    fn save_schedule(&self, schedule: StoredSchedule) -> Result<Schedule, Error> {
        self.store.add_schedule(&schedule).map_err(invalid)?;
        tracing::info!(schedule = %schedule.name, "added a schedule");
        self.schedules_changed.notify_one();
        self.schedule(&schedule.id)
    }

    /// The schedule `request` asks for, checked, as `schedules/add` and a Bot's `add_schedule`
    /// tool write it down; its name is checked as it's written.
    pub(crate) fn new_schedule(
        &self,
        request: AddScheduleRequest,
    ) -> Result<StoredSchedule, Error> {
        let name = request.name.trim().to_owned();
        if name.is_empty() {
            return Err(invalid("a schedule needs a name".to_owned()));
        }
        if request.prompt.is_empty() {
            return Err(invalid("a schedule needs a prompt".to_owned()));
        }
        if request.thread.is_some() && request.overlap == Overlap::Allow {
            return Err(invalid(
                "a schedule that prompts one thread can't overlap its runs: they'd queue there"
                    .to_owned(),
            ));
        }
        let zone = request.zone.unwrap_or_else(scheduler::local_zone);
        let now = self.config.clock.now();
        let (cron, at) = match (request.cron, request.at) {
            (Some(_), Some(_)) => {
                return Err(invalid(
                    "a schedule has a cron expression or a time (at), not both",
                ));
            }
            (None, None) => {
                return Err(invalid(
                    "a schedule needs a cron expression, or a time (at) for a one-off",
                ));
            }
            (Some(cron), None) => {
                let cron = cron.trim().to_owned();
                Plan::new(&cron, &zone).map_err(invalid)?;
                (cron, None)
            }
            (None, Some(at)) => {
                let plan = Plan::once(at, &zone).map_err(invalid)?;
                if at <= now {
                    return Err(invalid(format!(
                        "a one-off's time has to come after now: {} has passed",
                        plan.describe(at)
                    )));
                }
                (String::new(), Some(at))
            }
        };
        let (host_id, run, bot_id) = match &request.bot {
            Some(by) => {
                if request.host.is_some()
                    || request.agent_id.is_some()
                    || request.cwd.is_some()
                    || request.policy.is_some()
                    || request.mode.is_some()
                    || request.thread.is_some()
                {
                    return Err(invalid(
                        "a Bot's schedule names the Bot in place of host, agentId, cwd, policy, \
                         mode and thread",
                    ));
                }
                if request.overlap == Overlap::Allow {
                    return Err(invalid(
                        "a Bot's schedule prompts its thread, so its occurrences can't overlap",
                    ));
                }
                let bot = self
                    .store
                    .find_bot(by)
                    .map_err(internal)?
                    .ok_or_else(|| invalid(format!("there's no Bot {by}")))?;
                let run = ScheduledRun::Host(weave_host_protocol::dispatcher::HostRun {
                    agent_id: bot.agent_id,
                    cwd: bot.home,
                    prompt: request.prompt,
                    policy: bot.policy,
                    mode: bot.mode,
                    thread: None,
                });
                (bot.host_id, run, Some(bot.id))
            }
            None if request.host.is_none() && request.thread.is_some() => {
                if request.agent_id.is_some()
                    || request.cwd.is_some()
                    || request.policy.is_some()
                    || request.mode.is_some()
                {
                    return Err(invalid(
                        "Native Threads own their tool policy and execution settings",
                    ));
                }
                let thread = request
                    .thread
                    .ok_or_else(|| invalid("Choose a native Thread"))?;
                let prompt = request
                    .prompt
                    .into_iter()
                    .map(|block| match block {
                        agent_client_protocol::v1::schema::ContentBlock::Text(text) => {
                            Ok(text.text)
                        }
                        _ => Err(invalid("A native trigger needs a text prompt")),
                    })
                    .collect::<Result<Vec<_>, _>>()?
                    .join("\n");
                if prompt.trim().is_empty() || prompt.len() > 65536 {
                    return Err(invalid("Choose a non-empty prompt up to 64 KiB"));
                }
                (
                    String::new(),
                    ScheduledRun::Native {
                        thread,
                        prompt,
                        bot: None,
                    },
                    None,
                )
            }
            None => {
                let (Some(host), Some(agent_id), Some(cwd), Some(policy)) =
                    (request.host, request.agent_id, request.cwd, request.policy)
                else {
                    return Err(invalid(
                        "a schedule names a Bot, or a Host with agentId, cwd and policy",
                    ));
                };
                if request.thread.is_some()
                    && policy.otherwise == weave_host_protocol::policy::Unapproved::Wait
                {
                    return Err(invalid(
                        "choose waiting on a schedule that starts a new thread",
                    ));
                }
                let host = self.resolve_host(&host)?;
                let run = ScheduledRun::Host(weave_host_protocol::dispatcher::HostRun {
                    agent_id,
                    cwd,
                    prompt: request.prompt,
                    policy,
                    mode: request.mode,
                    thread: request.thread,
                });
                (host.host_id, run, None)
            }
        };
        Ok(StoredSchedule {
            id: StoredSchedule::new_id(),
            name,
            cron,
            at,
            zone,
            host_id,
            run,
            bot_id,
            missed: request.missed,
            overlap: request.overlap,
            created_at: now,
            considered_until: now,
            paused: None,
            failures: 0,
            wake_call: None,
            made_call: None,
        })
    }

    fn remove_schedule(&self, by: &str) -> Result<(), Error> {
        let schedule = self.resolve_schedule(by)?;
        self.store.remove_schedule(&schedule.id).map_err(internal)?;
        if matches!(schedule.run, ScheduledRun::Native { .. }) {
            self.native_changed.notify_one();
        }
        tracing::info!(schedule = %schedule.name, "removed a schedule");
        self.schedules_changed.notify_one();
        Ok(())
    }

    fn pause_schedule(&self, by: &str) -> Result<Schedule, Error> {
        let schedule = self.resolve_schedule(by)?;
        self.store
            .pause(&schedule.id, "you paused it")
            .map_err(internal)?;
        self.schedules_changed.notify_one();
        self.schedule(&schedule.id)
    }

    fn resume_schedule(&self, by: &str) -> Result<Schedule, Error> {
        let schedule = self.resolve_schedule(by)?;
        self.store
            .resume(&schedule.id, self.config.clock.now())
            .map_err(internal)?;
        self.schedules_changed.notify_one();
        self.schedule(&schedule.id)
    }

    fn run_schedule(&self, by: &str) -> Result<Occurrence, Error> {
        let schedule = self.resolve_schedule(by)?;
        let plan = Plan::of(&schedule).map_err(internal)?;
        let now = self.config.clock.now();
        match scheduler::fire(self, &schedule, &plan, now, false, true, now).map_err(internal)? {
            Fired::Started(occurrence, _) | Fired::Skipped(occurrence) => Ok(occurrence),
            Fired::Already => Err(invalid("it was run by hand a moment ago; try again")),
        }
    }

    fn occurrences(&self, by: Option<&str>, limit: Option<u32>) -> Result<Vec<Occurrence>, Error> {
        let schedule = by.map(|by| self.resolve_schedule(by)).transpose()?;
        self.store
            .occurrences(
                schedule.as_ref().map(|schedule| schedule.id.as_str()),
                limit.unwrap_or(50),
            )
            .map_err(internal)
    }

    fn status(&self) -> Result<DispatcherStatus, Error> {
        Ok(DispatcherStatus {
            version: env!("CARGO_PKG_VERSION").to_owned(),
            pid: std::process::id(),
            started_at: self.started_at,
            name: self.config.name.clone(),
            database: self.config.paths.database().display().to_string(),
            pending: self.store.pending_count(None).map_err(internal)?,
            id: self.id.clone(),
            remote: self.remote.address(),
            devices: u32::try_from(self.store.devices().map_err(internal)?.len())
                .unwrap_or(u32::MAX),
        })
    }

    fn hosts(&self) -> Result<Vec<DispatcherHost>, Error> {
        let stored = self.store.hosts().map_err(internal)?;
        let links = lock(&self.links);
        stored
            .into_iter()
            .map(|host| {
                let seen = links.get(&host.host_id).map(Link::seen).unwrap_or_default();
                let (status, why) = match (&host.refused, &host.public_key) {
                    (Some(why), _) => (Reachability::Refused, Some(why.clone())),
                    (None, None) => (
                        Reachability::Unjoined,
                        Some(
                            "it was paired before Hosts joined the Dispatcher: `weave hosts add` \
                             there joins it"
                                .to_owned(),
                        ),
                    ),
                    (None, Some(_)) => match (seen.status, seen.why) {
                        (Reachability::Unchecked, None) => (
                            Reachability::Unchecked,
                            Some("it hasn't connected since the Dispatcher started".to_owned()),
                        ),
                        (status, why) => (status, why),
                    },
                };
                Ok(DispatcherHost {
                    pending: self
                        .store
                        .pending_count(Some(&host.host_id))
                        .map_err(internal)?,
                    host_id: host.host_id,
                    name: host.name,
                    url: host.url,
                    device_id: host.device_id,
                    paired_at: host.paired_at,
                    joined_at: host.joined_at,
                    here: host.here,
                    connected: seen.connected,
                    status,
                    why,
                    connected_at: seen.connected_at,
                })
            })
            .collect()
    }

    /// Forget the Host `host` names, closing its link and the connections that proved its key,
    /// but the API connection `asking`, if it's one, which ends once answered.
    async fn remove_host(self: &Arc<Self>, host: &str, asking: Option<u64>) -> Result<(), Error> {
        let found = self.resolve_host(host)?;
        self.store.remove_host(&found.host_id).map_err(internal)?;
        let link = lock(&self.links).remove(&found.host_id);
        self.inbox_watchers.changed();
        self.carries.close_host(&found.host_id);
        let clients = match asking {
            Some(asking) => lock(&self.host_clients).remove_except(&found.host_id, asking),
            None => lock(&self.host_clients).remove(&found.host_id),
        };
        for client in clients {
            client.close(CLOSE_REVOKED);
        }
        if let Some(link) = link {
            link.revoke();
            link.stopped().await;
        }
        tracing::info!(host = %found.host_id, name = %found.name, "forgot a Host");
        self.bots_changed();
        api::stop_if_unused(self).await;
        Ok(())
    }
}

/// What the Dispatcher says hello to Hosts as.
fn client_info() -> ClientInfo {
    ClientInfo {
        name: CLIENT_NAME.to_owned(),
        version: env!("CARGO_PKG_VERSION").to_owned(),
    }
}

/// The request was wrong, saying how: in the message, which clients show.
pub(crate) fn invalid(why: impl Into<String>) -> Error {
    let mut error = Error::invalid_params();
    error.message = why.into();
    error
}

fn internal(why: String) -> Error {
    let mut error = Error::internal_error();
    error.message = why;
    error
}

pub(crate) fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

pub(crate) fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |since| {
            u64::try_from(since.as_millis()).unwrap_or(u64::MAX)
        })
}

/// This computer's name, without macOS's `.local`.
pub fn computer_name() -> String {
    #[cfg(unix)]
    {
        let mut buffer = [0u8; 256];
        // SAFETY: the buffer is ours and its length is given.
        let read = unsafe { libc::gethostname(buffer.as_mut_ptr().cast(), buffer.len()) };
        if read == 0 {
            let end = buffer.iter().position(|byte| *byte == 0).unwrap_or(0);
            let name = String::from_utf8_lossy(&buffer[..end]);
            let name = name.strip_suffix(".local").unwrap_or(&name);
            if !name.is_empty() {
                return name.to_owned();
            }
        }
    }
    "this computer".to_owned()
}
