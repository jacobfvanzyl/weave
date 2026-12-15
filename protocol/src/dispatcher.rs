//! The Dispatcher's API (ADR 0027, WVE-175): what the `weave` CLI asks the Dispatcher, over its
//! Unix socket on its own computer, or over its WebSocket from the person's other devices,
//! paired with it (WVE-176). The Dispatcher is a client of the
//! person's Hosts, which join it and keep a connection open to it (ADR 0030, WVE-194): the
//! Hosts that joined and how each stands, its schedules (WVE-145) and their occurrences, the
//! person's Projects (ADR 0031, WVE-189), which [`crate::projects`] places threads in, and their
//! Bots (ADR 0028, WVE-118), whose work goes on in ordinary threads on one Host.
//! Its devices are managed with `devices/*`, on its own computer only; Hosts pair with nothing
//! since WVE-197, and take the Dispatcher's word for the devices it carries to them.
//!
//! A Host's own connection begins with `dispatcher/challenge` and [`ConnectHostRequest`], after
//! which the Dispatcher says `host/hello` to it on the same connection. The Host's side of
//! joining is in the Host protocol: [`JoinDispatcherRequest`] and [`LeaveDispatcherRequest`],
//! for clients on the Host's own computer.
//!
//! The person's devices reach their Hosts through the Dispatcher (WVE-195): a device asks for a
//! Host with [`OpenHostRequest`], the Dispatcher asks that Host with [`CarryRequest`] to open a
//! connection of its own, which the Host presents with [`HostCarryRequest`], the Dispatcher
//! proving its key there by signing the Host's nonce, and the Dispatcher joins the two and passes
//! the Host protocol through unchanged. The specification is
//! `docs/specs/wve-175-dispatcher.md`.

use std::path::PathBuf;

use agent_client_protocol::JsonRpcNotification;
use agent_client_protocol::JsonRpcRequest;
use agent_client_protocol::JsonRpcResponse;
use agent_client_protocol::v1::schema::ContentBlock;
use agent_client_protocol::v1::schema::ToolKind;
use serde::Deserialize;
use serde::Serialize;

use crate::Empty;
use crate::Timestamp;
use crate::agents::AgentId;
use crate::devices::DeviceInfo;
use crate::devices::Jwk;
use crate::dotfiles::DotfilesActiveMode;
use crate::dotfiles::DotfilesConflict;
use crate::dotfiles::DotfilesMode;
use crate::hello::Auth;
use crate::hello::ClientInfo;
use crate::pending::PendingSummary;
use crate::pending::Resolution;
use crate::policy::PermissionPolicy;
use crate::policy::Unapproved;
use crate::threads::ThreadId;
use crate::threads::TurnState;
use crate::turns::TurnId;
use crate::worktrees::InitRepositoryResponse;

/// How the Dispatcher's last attempt to connect to a Host went.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum Reachability {
    /// It took the Dispatcher's key at hello; the Dispatcher may be connected to it now.
    Reachable,
    /// It hasn't connected since the Dispatcher started.
    Unchecked,
    /// It left the Dispatcher, or refused its key: joining again is the way back.
    Refused,
    /// It was paired before Hosts joined the Dispatcher (ADR 0030), which no longer dials it:
    /// `weave hosts add` there joins it.
    Unjoined,
    /// Its computer answered at the URL, but no weave Host did, as when the Host isn't running
    /// there.
    Down,
    /// Nothing answered at the URL, as when the computer is asleep or off the tailnet.
    Unreachable,
    /// Another weave Host answers at the URL.
    OtherHost,
}

/// The Dispatcher API's version, which a client and the Dispatcher must share.
pub const DISPATCHER_PROTOCOL: u32 = 2;

/// The subprotocol a client of the Dispatcher's WebSocket asks for, so one that reached a Host
/// instead fails at the upgrade.
pub const DISPATCHER_SUBPROTOCOL: &str = "weave-dispatcher";

/// The subprotocol a Host asks for on the connection it opens to the Dispatcher it joined
/// (ADR 0030), beside the devices' [`DISPATCHER_SUBPROTOCOL`], and on each connection it opens
/// for the Dispatcher to carry a device's ([`HostCarryRequest`]).
pub const DISPATCHER_HOST_SUBPROTOCOL: &str = "weave-dispatcher-host";

/// The subprotocol a device asks for on a connection the Dispatcher carries to one of the
/// person's Hosts (ADR 0030, WVE-195): its challenge, hello and [`OpenHostRequest`], then the
/// Host protocol, a terminal's stream or a screen's, passed through unchanged.
pub const DISPATCHER_CARRY_SUBPROTOCOL: &str = "weave-dispatcher-carry";

/// The [`crate::hello::HelloResponse::features`] entry of a Host the Dispatcher can carry
/// devices' connections to: it answers [`CarryRequest`] from the Dispatcher it joined, and takes
/// [`Auth::Dispatcher`] on the connections it opens for that.
pub const CARRY_FEATURE: &str = "carry";

/// The [`DispatcherHello::features`] entry of a Dispatcher that keeps Projects (ADR 0031,
/// WVE-189): it answers `projects/*`.
pub const PROJECTS_FEATURE: &str = "projects";

/// The [`DispatcherHello::features`] entry of a Dispatcher that clones git Projects onto Hosts
/// without a location yet (WVE-217): it answers `projects/clone` and `projects/cloneCancel`.
pub const PROJECTS_CLONE_FEATURE: &str = "projects_clone";

/// The [`DispatcherHello::features`] entry of a Dispatcher that keeps the person's credentials
/// (ADR 0036, WVE-239): it answers `credentials/*`.
pub const CREDENTIALS_FEATURE: &str = "credentials";

/// The [`DispatcherHello::features`] entry of a Dispatcher that launches and manages cloud
/// machines using tokens from its credential store (ADR 0036, WVE-238, WVE-239): it answers
/// `machines/*`.
pub const MACHINES_FEATURE: &str = "machines";

/// The [`DispatcherHello::features`] entry of a Dispatcher that pulls the person's dotfiles from
/// git and syncs them to Hosts (ADR 0037, WVE-243): it answers `dotfiles/*`.
pub const DOTFILES_FEATURE: &str = "dotfiles";

/// The [`DispatcherHello::features`] entry of a Dispatcher that keeps Bots (ADR 0028, WVE-118):
/// it answers `bots/*`, and `schedules/add` takes `bot`, and `at` for a one-off.
pub const BOTS_FEATURE: &str = "bots";

/// The [`DispatcherHello::features`] entry of a Dispatcher that makes a Bot's home itself
/// (WVE-178): `bots/add` asks the Bot's Host to make it with `repos/init`, takes no `home` for
/// `~/bots/<name>`, takes `job`, and answers what making the home did ([`AddBotResponse`]); a
/// Bot says which Bot made it, if one did; and `schedules/list` takes `bot`.
pub const BOTS_HOME_FEATURE: &str = "bots_home";

/// The [`DispatcherHello::features`] entry of a Dispatcher that answers `bots/watch` and
/// `bots/unwatch` (WVE-178).
pub const BOTS_WATCH_FEATURE: &str = "bots_watch";

/// The [`DispatcherHello::features`] entry of a Dispatcher that keeps a Bot's avatar (WVE-223):
/// a Bot's `emoji` and `color`, which `bots/add` and `bots/update` take.
pub const BOTS_AVATAR_FEATURE: &str = "bots_avatar";

/// The [`DispatcherHello::features`] entry of a Dispatcher that keeps a Bot's last message
/// preview and synced read state (WVE-265): `lastMessage`, `lastMessageAt` and `lastReadAt` on
/// [`Bot`], and `bots/markRead`.
pub const BOTS_READ_FEATURE: &str = "bots_read";

/// The person's outstanding requests across Hosts (WVE-278).
pub const INBOX_FEATURE: &str = "inbox";
/// Per-source preferences and dismissible notices alongside Host requests (WVE-282).
pub const NOTIFICATIONS_FEATURE: &str = "notifications";
/// Paired iOS registrations and local-only provider configuration (WVE-280).
pub const PUSH_FEATURE: &str = "push";
/// The [`DispatcherHello::features`] entry of a Dispatcher that carries a screen's stream
/// ([`CarriedStream::Screen`], WVE-236); one without it refuses `hosts/open` for one.
pub const CARRY_SCREENS_FEATURE: &str = "carry_screens";

/// How long a pending request in a Bot's thread waits for the person before the Bot's schedules
/// pause, unless the Bot says otherwise: 12 hours, in milliseconds.
pub const DEFAULT_PAUSE_AFTER: u64 = 12 * 60 * 60 * 1000;

/// The device the Dispatcher's own computer is, on a connection carried from its socket: it
/// proves nothing, as the socket's peer is the Dispatcher's own user, and is named after the
/// computer.
pub const LOCAL_DEVICE: &str = "local";

/// What a device signs in `dispatcher/hello`: the UTF-8 bytes of this line, which no Host
/// takes, as no Dispatcher takes a Host's ([`crate::devices::auth_message`]).
pub fn dispatcher_auth_message(dispatcher_id: &str, device_id: &str, nonce: &str) -> String {
    format!("weave-dispatcher-auth/1 {dispatcher_id} {device_id} {nonce}")
}

/// What a Host signs in `hosts/connect`: the UTF-8 bytes of this line, which neither a device's
/// hello to the Dispatcher nor a Host's hello takes.
pub fn host_connect_message(dispatcher_id: &str, host_id: &str, nonce: &str) -> String {
    format!("weave-dispatcher-host-auth/1 {dispatcher_id} {host_id} {nonce}")
}

/// What a client signs in `dispatcher/hello` to prove the key of the Host on its computer, a
/// Host that joined the Dispatcher (WVE-260): the UTF-8 bytes of this line, which neither the
/// Host's own `hosts/connect` nor a device's hello takes.
pub fn dispatcher_host_auth_message(dispatcher_id: &str, host_id: &str, nonce: &str) -> String {
    format!("weave-dispatcher-host-client/1 {dispatcher_id} {host_id} {nonce}")
}

/// What the Dispatcher signs in answer to `hosts/carry` ([`HostCarried`]): the UTF-8 bytes of
/// this line, binding the Host's own nonce to the token it presented, which no hello, Host's or
/// device's, takes.
pub fn carry_message(dispatcher_id: &str, host_id: &str, token: &str, nonce: &str) -> String {
    format!("weave-dispatcher-carry/1 {dispatcher_id} {host_id} {token} {nonce}")
}

/// Where a Host reaches the Dispatcher: its WebSocket, through its Tailscale Serve entry, or on
/// the Dispatcher's own computer the socket in its directory that Hosts connect to.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum DispatcherAddress {
    Url(String),
    Socket(PathBuf),
}

impl std::fmt::Display for DispatcherAddress {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Url(url) => f.write_str(url),
            Self::Socket(path) => write!(f, "{}", path.display()),
        }
    }
}

/// `dispatcher/hello`: the first request on a connection. Until it succeeds, the Dispatcher
/// answers every other request with [`crate::errors::UNAUTHENTICATED`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "dispatcher/hello", response = DispatcherHello)]
pub struct DispatcherHelloRequest {
    /// [`DISPATCHER_PROTOCOL`] as the client speaks it.
    pub protocol: u32,
    pub client: ClientInfo,
    /// How the connection authenticates: none is [`Auth::Local`], on the Unix socket. On the
    /// WebSocket, a paired device's signature of its `dispatcher/challenge`, as
    /// [`dispatcher_auth_message`] spells it, or a pairing with a code.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth: Option<Auth>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct DispatcherHello {
    pub protocol: u32,
    /// The weave release the Dispatcher runs.
    pub version: String,
    /// The Dispatcher's own id, which stays the same across restarts and which a device checks
    /// is the Dispatcher it paired with.
    #[serde(default)]
    pub id: String,
    /// The paired device a remote client connected as; none for a local client.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device: Option<DeviceInfo>,
    /// Optional parts of its API it answers, such as [`PROJECTS_FEATURE`]. A Dispatcher from
    /// before them says none.
    #[serde(default)]
    pub features: Vec<String>,
}

impl DispatcherHello {
    /// Whether the Dispatcher answers the optional part of its API `feature` names.
    pub fn offers(&self, feature: &str) -> bool {
        self.features.iter().any(|offered| offered == feature)
    }
}

/// `dispatcher/challenge`: what a paired device signs in its `dispatcher/hello`. Only on the
/// WebSocket, before hello.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "dispatcher/challenge", response = DispatcherChallenge)]
pub struct DispatcherChallengeRequest {}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct DispatcherChallenge {
    /// The Dispatcher's id, which the device checks is the Dispatcher it paired with.
    pub dispatcher_id: String,
    /// 32 random bytes, in unpadded base64url, good for one hello on this connection.
    pub nonce: String,
    pub expires_at: Timestamp,
}

/// `dispatcher/status`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "dispatcher/status", response = DispatcherStatus)]
pub struct DispatcherStatusRequest {}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct DispatcherStatus {
    pub version: String,
    pub pid: u32,
    pub started_at: Timestamp,
    /// What it calls itself to the Hosts that join it.
    pub name: String,
    /// Its database.
    pub database: String,
    /// Work written down for a Host that the Host hasn't taken yet.
    pub pending: u32,
    /// Its id, which its paired devices know it by.
    #[serde(default)]
    pub id: String,
    /// Where its WebSocket listens, while a paired device or a Host that joined over it keeps
    /// remote access on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote: Option<String>,
    /// The devices paired with it.
    #[serde(default)]
    pub devices: u32,
}

/// A Host that joined the Dispatcher, which is a client of it with the `service` role.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct DispatcherHost {
    pub host_id: String,
    /// What the Dispatcher calls it.
    pub name: String,
    /// Where the Dispatcher dialed it, for a Host paired before Hosts joined it
    /// ([`Reachability::Unjoined`]); empty for one that joined.
    #[serde(default)]
    pub url: String,
    /// The device the Host knows the Dispatcher as.
    pub device_id: String,
    /// When it first paired or joined.
    pub paired_at: Timestamp,
    /// When it last joined; none for a Host paired before Hosts joined the Dispatcher.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub joined_at: Option<Timestamp>,
    /// It joined over the Dispatcher's socket, on the Dispatcher's own computer.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub here: bool,
    /// Connected now.
    pub connected: bool,
    /// How the last attempt to connect went.
    pub status: Reachability,
    /// Why it failed, when it did.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub why: Option<String>,
    /// When it last connected.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connected_at: Option<Timestamp>,
    /// Work written down for it that it hasn't taken yet.
    pub pending: u32,
}

/// `hosts/list`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "hosts/list", response = ListHostsResponse)]
pub struct ListHostsRequest {}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct ListHostsResponse {
    pub hosts: Vec<DispatcherHost>,
}

/// `hosts/offer`: a one-time code a Host joins the Dispatcher with, good for five minutes
/// (ADR 0030). For a Host on another computer it turns the Dispatcher's WebSocket on, as
/// `devices/offer` does, and gives its URL. For one on the Dispatcher's own computer (`here`),
/// which only a client there may ask for, it gives the socket Hosts connect to instead.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "hosts/offer", response = OfferHostResponse)]
pub struct OfferHostRequest {
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub here: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct OfferHostResponse {
    /// 128 random bits in Crockford base32.
    pub code: String,
    pub expires_at: Timestamp,
    /// Where the Host connects to join.
    pub address: DispatcherAddress,
}

/// `hosts/connect`: the request a Host's own connection begins with, after
/// `dispatcher/challenge`: who it is, and its signature of the challenge, as
/// [`host_connect_message`] spells it. Joining, it gives the code `hosts/offer` showed and the
/// key it signs with. Once the Dispatcher answers, it says `host/hello` to the Host on the same
/// connection; a refusal answers [`crate::errors::UNAUTHENTICATED`] and closes it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "hosts/connect", response = HostConnected)]
#[serde(rename_all = "camelCase")]
pub struct ConnectHostRequest {
    /// [`DISPATCHER_PROTOCOL`] as the Host speaks it.
    pub protocol: u32,
    pub host_id: String,
    /// What the Host calls itself, which the Dispatcher calls it when it joins.
    pub name: String,
    /// The weave release the Host runs.
    pub version: String,
    pub signature: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub join: Option<HostJoin>,
}

/// A Host joining: the code `hosts/offer` gave, and the Host's P-256 public key.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct HostJoin {
    pub code: String,
    pub public_key: Jwk,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct HostConnected {
    pub dispatcher_id: String,
    /// What the Dispatcher calls itself.
    pub dispatcher_name: String,
    /// The Dispatcher's P-256 public key. At `host/hello` it signs the Host's challenge with it,
    /// as [`crate::devices::auth_message`] spells it, with its id as the device's.
    pub public_key: Jwk,
    /// What the Dispatcher calls the Host.
    pub name: String,
}

/// `hosts/remove`: forget a Host, by id or name, and the work still written down for it. A
/// Host connected now is told, as its connection closes with
/// [`crate::websocket::CLOSE_REVOKED`], and forgets that it joined.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "hosts/remove", response = Empty)]
pub struct RemoveHostRequest {
    pub host: String,
}

/// What a connection the Dispatcher carries to a Host carries (ADR 0030, WVE-195).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum CarriedStream {
    /// The Host protocol, from `host/hello` on, with `auth: {method: "dispatcher"}`.
    #[default]
    Host,
    /// One terminal's stream, opened with the ticket `terminals/attach` gave on a carried
    /// connection of the same device's ([`crate::terminals::stream`]).
    Terminal,
    /// One window's stream, opened with the ticket `screens/attach` gave on a carried connection
    /// of the same device's ([`crate::screens::stream`]).
    Screen,
}

/// `hosts/open`: the last request on a connection a device asks the Dispatcher to carry to one
/// of the person's Hosts (ADR 0030, WVE-195), after its challenge and hello: on the WebSocket
/// with [`DISPATCHER_CARRY_SUBPROTOCOL`], or on the Dispatcher's socket on its own computer. The
/// Dispatcher answers once the Host has opened a connection of its own to be joined to this one,
/// and from then on passes what either sends to the other unchanged. A Host it isn't connected
/// to answers [`crate::errors::HOST_UNAVAILABLE`] at once, with [`HostUnavailable`] as its data.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "hosts/open", response = OpenedHost)]
pub struct OpenHostRequest {
    /// By id or name, as `hosts/list` gives them.
    pub host: String,
    #[serde(default)]
    pub stream: CarriedStream,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct OpenedHost {
    pub host_id: String,
    /// What the Dispatcher calls it.
    pub name: String,
}

/// Why the Dispatcher can't carry a connection to a Host: the `data` of the
/// [`crate::errors::HOST_UNAVAILABLE`] that `hosts/open` answers, as `hosts/list` says it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct HostUnavailable {
    pub status: Reachability,
    pub why: String,
}

/// `hosts/carry`: on a connection a Host opens to the Dispatcher it joined with
/// [`DISPATCHER_HOST_SUBPROTOCOL`], after `dispatcher/challenge`, in place of `hosts/connect`:
/// the token a [`CarryRequest`] gave it, and a nonce of the Host's own, which the Dispatcher
/// signs ([`HostCarried`]). Once the Host has checked the signature with the key it learned when
/// it joined, the connection is the Host's end of the device's, and the Host serves it; without
/// the signature, or with a wrong one, the Host closes it, serving nothing.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "hosts/carry", response = HostCarried)]
pub struct HostCarryRequest {
    pub token: String,
    /// 32 random bytes, in unpadded base64url, fresh for this connection.
    pub nonce: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct HostCarried {
    /// The Dispatcher's signature of [`carry_message`] with its own key, as a device's in
    /// `host/hello`: DER, in unpadded base64url.
    pub signature: String,
}

/// `dispatcher/carry`, in the Host protocol: the Dispatcher the Host joined asks it, over the
/// connection the Host keeps open to it, to open another for a device's (ADR 0030, WVE-195).
/// The Host connects to the Dispatcher where it joined it, presents `token` in
/// [`HostCarryRequest`] with a nonce the Dispatcher signs, and answers once it has checked the
/// signature; then it serves that connection for `device`, a paired device of the Dispatcher's,
/// as a remote client of `stream`'s kind. Only the Dispatcher the Host joined may ask, on the connection the Host
/// opened to it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "dispatcher/carry", response = Empty)]
pub struct CarryRequest {
    /// Random, and good once for a few seconds.
    pub token: String,
    pub device: DeviceInfo,
    #[serde(default)]
    pub stream: CarriedStream,
}

/// What a schedule does about an occurrence it missed, as while its computer slept.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum Missed {
    /// Run the latest missed occurrence once, late, within the look-back; skip the rest.
    #[default]
    Latest,
    /// Skip every missed occurrence.
    Skip,
}

/// What a schedule does when an occurrence comes while its previous one is still waiting or
/// running.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum Overlap {
    /// Skip it.
    #[default]
    Skip,
    /// Start it anyway, in a thread of its own: only for a schedule that starts a new thread
    /// each time.
    Allow,
}

/// A schedule: a trigger whose occurrences start a headless turn on one of the person's Hosts
/// at the times its cron expression gives, in its time zone, or once at the time it names (a
/// one-off). A Bot's schedule prompts the Bot (WVE-118): its Host, agent, directory, policy,
/// mode and thread are the Bot's as it lists now.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct Schedule {
    pub id: String,
    pub name: String,
    /// Five fields, minute to weekday, or a name such as `@daily`; empty for a one-off.
    pub cron: String,
    /// A one-off's time, its one occurrence's (feature `bots`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at: Option<Timestamp>,
    /// An IANA time zone, such as `Africa/Johannesburg`.
    pub zone: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub host_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub host_name: String,
    /// The Bot each occurrence prompts, for a Bot's schedule (feature `bots`): `run` gives its
    /// agent, home as `cwd`, policy, mode and current thread.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot_name: Option<String>,
    /// The Bot asked for it itself, from one of its threads, with the Dispatcher's `wake_me`
    /// tool (feature `bots`): a one-off, which the Dispatcher forgets a week after its time once
    /// its occurrence is over. Absent for the person's own schedules.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub wake_up: bool,
    #[serde(flatten)]
    pub run: ScheduledRun,
    pub missed: Missed,
    pub overlap: Overlap,
    pub created_at: Timestamp,
    /// Why it's paused, when it is: by the person, or after failing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub paused: Option<String>,
    /// Its occurrences that failed or were interrupted in a row.
    pub failures: u32,
    /// When it next runs, unless it's paused; absent for a one-off once its time has come.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_at: Option<Timestamp>,
    /// That, in its time zone: "Wed 4 Nov 09:00 SAST".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next: Option<String>,
    /// Its latest occurrence.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last: Option<Occurrence>,
}

/// A native schedule pins a Thread when created. A Host run carries legacy launch settings.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(untagged)]
pub enum ScheduledRun {
    Native {
        thread: ThreadId,
        prompt: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        bot: Option<String>,
    },
    Host(HostRun),
}

impl ScheduledRun {
    pub fn thread(&self) -> Option<&ThreadId> {
        match self {
            Self::Native { thread, .. } => Some(thread),
            Self::Host(run) => run.thread.as_ref(),
        }
    }

    pub fn host(&self) -> Option<&HostRun> {
        match self {
            Self::Native { .. } => None,
            Self::Host(run) => Some(run),
        }
    }
}

/// What each of a legacy schedule's occurrences starts on its Host.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct HostRun {
    pub agent_id: AgentId,
    pub cwd: PathBuf,
    pub prompt: Vec<ContentBlock>,
    pub policy: PermissionPolicy,
    /// The mode a new thread starts in; the agent's configured one when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    /// The thread each occurrence prompts; each starts a new one when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread: Option<ThreadId>,
}

/// How one occurrence of a schedule went.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum OccurrenceState {
    /// Not run, saying why.
    Skipped,
    /// Written down for its Host, which hasn't taken it yet, as while it's unreachable.
    Waiting,
    /// Its Host started its turn.
    Started,
    /// Its turn is over, as `outcome` says.
    Finished,
    /// Its Host refused it, saying why.
    Failed,
}

/// One time a schedule came due, or was run by hand.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct Occurrence {
    pub id: String,
    pub schedule_id: String,
    /// The time it was due: when it was run by hand, for one that was.
    pub scheduled_at: Timestamp,
    /// It started more than a minute after it was due, as a catch-up does.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub late: bool,
    /// Run by hand (`schedules/run`).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub manual: bool,
    pub state: OccurrenceState,
    /// How its turn ended, once it's finished.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<TurnState>,
    /// Why it was skipped or failed, or what its turn's error said.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub why: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<ThreadId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<TurnId>,
    pub recorded_at: Timestamp,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<Timestamp>,
}

/// `schedules/list`: every schedule, or with `bot` (feature `bots_home`) only the schedules
/// that prompt that Bot, its wake-ups included.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "schedules/list", response = ListSchedulesResponse)]
pub struct ListSchedulesRequest {
    /// By id or name; invalid params for none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct ListSchedulesResponse {
    pub schedules: Vec<Schedule>,
}

/// `schedules/add`: a schedule with `cron`, or a one-off with `at` (feature `bots`), that names
/// either a Host with `agentId`, `cwd` and `policy`, and maybe `mode` or `thread`, or a Bot
/// (feature `bots`) in place of all of those. Invalid params, saying why, for both or neither of
/// each pair.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "schedules/add", response = ScheduleResponse)]
#[serde(rename_all = "camelCase")]
pub struct AddScheduleRequest {
    /// Unique among the Dispatcher's schedules.
    pub name: String,
    /// Absent for a one-off, which gives `at`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cron: Option<String>,
    /// A one-off's time, after now, in place of `cron`: it has one occurrence then, or a
    /// catch-up after it as `missed` says, and is kept, done, with that occurrence.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at: Option<Timestamp>,
    /// The Dispatcher's own time zone when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub zone: Option<String>,
    /// Omit for a named Bot or a native Thread.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
    /// The Bot each occurrence prompts, by id or name, in place of `host`, `agentId`, `cwd`,
    /// `policy`, `mode` and `thread`: the prompt goes into its current thread, or starts its
    /// first. Its `overlap` is `skip`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<AgentId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<PathBuf>,
    pub prompt: Vec<ContentBlock>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub policy: Option<PermissionPolicy>,
    /// The mode a new thread starts in; the agent's configured one when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    /// The thread each occurrence prompts; each starts a new one when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread: Option<ThreadId>,
    #[serde(default)]
    pub missed: Missed,
    #[serde(default)]
    pub overlap: Overlap,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct ScheduleResponse {
    pub schedule: Schedule,
}

/// `schedules/remove`: forget a schedule, by id or name, and its occurrences. One already
/// started runs on.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "schedules/remove", response = Empty)]
pub struct RemoveScheduleRequest {
    pub schedule: String,
}

/// `schedules/pause`: run nothing until resumed.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "schedules/pause", response = ScheduleResponse)]
pub struct PauseScheduleRequest {
    pub schedule: String,
}

/// `schedules/resume`: run again from now on, catching up nothing missed while paused, and
/// forget its failures.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "schedules/resume", response = ScheduleResponse)]
pub struct ResumeScheduleRequest {
    pub schedule: String,
}

/// `schedules/run`: run it now, as an occurrence of its own, paused or not.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "schedules/run", response = OccurrenceResponse)]
pub struct RunScheduleRequest {
    pub schedule: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct OccurrenceResponse {
    pub occurrence: Occurrence,
}

/// `occurrences/list`: the latest occurrences, of one schedule or all, newest first.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "occurrences/list", response = ListOccurrencesResponse)]
pub struct ListOccurrencesRequest {
    /// By id or name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schedule: Option<String>,
    /// 50 when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct ListOccurrencesResponse {
    pub occurrences: Vec<Occurrence>,
}

/// What a Project's locations are, fixed when it's made.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum ProjectKind {
    /// A git repository on each Host, by its primary worktree, so all its worktrees are in
    /// the Project.
    Git,
    /// A directory outside any repository, as given.
    Directory,
}

impl ProjectKind {
    /// How it's named in messages: "git" or "directory".
    pub fn name(self) -> &'static str {
        match self {
            Self::Git => "git",
            Self::Directory => "directory",
        }
    }
}

/// Where a Project is on one of the person's Hosts.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ProjectLocation {
    /// The Host, by its id; `hosts/list` gives its name.
    pub host_id: String,
    /// Absolute on that Host's computer: a git Project's repository by its primary worktree.
    pub path: PathBuf,
}

/// A named piece of the person's work (ADR 0031, WVE-189), with at most one location on each of
/// their Hosts: a repository there, or a directory outside one. The Dispatcher keeps it, as the
/// only one of the person's programs that sees every Host; Hosts know nothing of it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct Project {
    /// `p-` and 20 hex digits.
    pub id: String,
    /// What it's shown as and named by, with its id: unique among the Dispatcher's Projects,
    /// ignoring case.
    pub name: String,
    pub kind: ProjectKind,
    /// A git Project's repository's remote, as [`crate::worktrees::GitLocation::remote`] gives
    /// it, such as `github.com/owner/name`: a clone with it on another Host may join the
    /// Project. Absent for a repository without one, and for a directory.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote: Option<String>,
    /// The name of the token credential whose git token this Project's Hosts get for `remote`
    /// (ADR 0036); absent when none is attached.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub git_credential: Option<String>,
    /// At most one for each Host, in the order they were added. Empty once every Host it was on
    /// has been removed from the Dispatcher.
    #[serde(default)]
    pub locations: Vec<ProjectLocation>,
    pub created_at: Timestamp,
    /// When it was renamed, or a location added or removed, last.
    pub updated_at: Timestamp,
}

impl Project {
    /// Its location on `host_id`, if it has one there.
    pub fn location(&self, host_id: &str) -> Option<&ProjectLocation> {
        self.locations
            .iter()
            .find(|location| location.host_id == host_id)
    }
}

/// A directory to make a location of a Project, as its Host's `worktrees/list` placed it: a
/// repository by its primary worktree, with the repository's remote, or a directory outside one,
/// as given.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct NewLocation {
    /// A Host that joined the Dispatcher, by its id.
    pub host_id: String,
    /// Absolute on that Host's computer.
    pub path: PathBuf,
    pub kind: ProjectKind,
    /// As [`crate::worktrees::GitLocation::remote`], for a repository that has one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote: Option<String>,
}

/// `projects/list`: the Projects, by name.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "projects/list", response = ListProjectsResponse)]
pub struct ListProjectsRequest {}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct ListProjectsResponse {
    pub projects: Vec<Project>,
}

/// `projects/get`: one Project, by id or name, ignoring case.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "projects/get", response = ProjectResponse)]
pub struct GetProjectRequest {
    pub project: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct ProjectResponse {
    pub project: Project,
}

/// `projects/add`: a new Project, of the kind its first location is. Invalid params, saying
/// why, for an empty name, a name another Project has ignoring case, a Host that hasn't joined
/// the Dispatcher, a path that isn't absolute, or a location another Project has.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "projects/add", response = ProjectResponse)]
#[serde(rename_all = "camelCase")]
pub struct AddProjectRequest {
    pub name: String,
    pub location: NewLocation,
    /// Attach this token credential for git HTTPS access to the Project's remote (ADR 0036).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub git_credential: Option<String>,
}

/// `projects/update`: rename a Project, remove its location on one Host, add one, and attach
/// or detach its git credential, in that order and all or none. A location added is refused
/// when it's another kind than the Project's, a repository whose remote isn't the Project's,
/// or on a Host where the Project has a location still: one at the same path again changes
/// nothing. A git Project without a remote takes the remote of a location added with one.
/// `gitCredential` is cleared with `null`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "projects/update", response = ProjectResponse)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProjectRequest {
    /// By id or name.
    pub project: String,
    /// Its new name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// Remove its location on this Host, by id or name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remove_host: Option<String>,
    /// Add this location.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub add: Option<NewLocation>,
    /// Attach a token credential for git HTTPS access to the Project's remote, or `null` to
    /// detach it (ADR 0036).
    #[serde(
        default,
        deserialize_with = "nullable",
        skip_serializing_if = "Option::is_none"
    )]
    #[cfg_attr(feature = "schema", schemars(with = "Option<String>"))]
    pub git_credential: Option<Option<String>>,
}

/// `projects/remove`: forget a Project, by id or name, and all its locations. What's in its
/// directories stays.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "projects/remove", response = Empty)]
pub struct RemoveProjectRequest {
    pub project: String,
}

/// Which transport protocol to derive a clone URL with from a Project's remote identity.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum CloneProtocol {
    Https,
    Ssh,
}

/// `projects/clone`: clone a git Project onto a connected Host that has no location for it yet,
/// supply the Project's `gitCredential` for the clone when unlocked (ADR 0036), register the new
/// location, and sync credentials to that Host (WVE-217).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "projects/clone", response = CloneProjectResponse)]
#[serde(rename_all = "camelCase")]
pub struct CloneProjectRequest {
    /// Project id or name, ignoring case.
    pub project: String,
    /// Target Host id or name, ignoring case.
    pub host: String,
    /// Client-chosen id used on [`ProjectCloneProgressNotification`] and
    /// [`CancelCloneProjectRequest`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clone_id: Option<String>,
    /// Destination directory on the target Host (absolute or under `~`). When absent, the
    /// Dispatcher picks a default from the Host's `projectsRoot`, the common parent of its
    /// existing git Projects, or `~/repos/<name>`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<PathBuf>,
    /// Override derived URL protocol (`https` or `ssh`); ignored if `url` is given.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub protocol: Option<CloneProtocol>,
    /// Explicit clone URL override.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct CloneProjectResponse {
    pub project: Project,
    pub location: ProjectLocation,
}

/// `projects/cloneCancel`: cancel an in-flight [`CloneProjectRequest`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "projects/cloneCancel", response = Empty)]
#[serde(rename_all = "camelCase")]
pub struct CancelCloneProjectRequest {
    pub clone_id: String,
}

/// `projects/cloneProgress`: progress update forwarded from the target Host while a
/// [`CloneProjectRequest`] is running.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcNotification)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[notification(method = "projects/cloneProgress")]
#[serde(rename_all = "camelCase")]
pub struct ProjectCloneProgressNotification {
    pub clone_id: String,
    pub project_id: String,
    pub host_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub phase: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub percent: Option<u8>,
    pub message: String,
}

/// What a credential is, which decides how a Host is given it (ADR 0036).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum CredentialKind {
    /// A value that doesn't change until the person replaces it, such as a git token.
    Token,
    /// What a vendor's own program wrote when the person signed in to it, which only the
    /// Dispatcher renews.
    SignIn,
}

/// A credential the Dispatcher keeps, without its value: nothing in the API answers one.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct Credential {
    pub name: String,
    pub kind: CredentialKind,
    /// The agent a sign-in is for, by its id.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    /// When a sign-in's current access token expires, if the Dispatcher could read it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<Timestamp>,
    /// Why renewing this sign-in last failed; absent once renewed or replaced.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub renewal_error: Option<String>,
    pub created_at: Timestamp,
    /// When its value was last set or renewed.
    pub updated_at: Timestamp,
}

/// Whether the Dispatcher can read the credentials it keeps.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum CredentialsState {
    /// No passphrase has been set, so it keeps none.
    Unset,
    /// It keeps them and has no key to read them with.
    Locked,
    Unlocked,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct CredentialsStatus {
    pub state: CredentialsState,
    /// Absent without restart support. True while the next service restart can recover the key.
    #[serde(
        default,
        rename = "rememberedUntilReboot",
        skip_serializing_if = "Option::is_none"
    )]
    pub remembered_until_reboot: Option<bool>,
    /// How many it keeps.
    pub count: u32,
}

/// `credentials/status`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "credentials/status", response = CredentialsStatus)]
pub struct CredentialsStatusRequest {}

/// `credentials/unlock`: give the Dispatcher the passphrase its credentials are encrypted
/// under. Only its derived key can survive a service restart, by local opt-in. With `create`, set the
/// passphrase, which only a Dispatcher with none takes. A wrong passphrase is
/// [`crate::errors::UNAUTHENTICATED`]. The passphrase is never stored or logged.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "credentials/unlock", response = CredentialsStatus)]
pub struct UnlockCredentialsRequest {
    pub passphrase: String,
    #[serde(
        default,
        rename = "rememberUntilReboot",
        skip_serializing_if = "std::ops::Not::not"
    )]
    pub remember_until_reboot: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub create: bool,
}

impl std::fmt::Debug for UnlockCredentialsRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("UnlockCredentialsRequest")
            .field("remember_until_reboot", &self.remember_until_reboot)
            .field("passphrase", &"…")
            .field("create", &self.create)
            .finish()
    }
}

/// `credentials/lock`: forget the key, so the Dispatcher reads none until it's unlocked again.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "credentials/lock", response = CredentialsStatus)]
pub struct LockCredentialsRequest {}

/// `credentials/list`: the credentials it keeps, by name, without their values; answered
/// while locked too.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "credentials/list", response = ListCredentialsResponse)]
pub struct ListCredentialsRequest {}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct ListCredentialsResponse {
    pub credentials: Vec<Credential>,
}

/// `credentials/set`: keep a credential under `name`, replacing the value and kind of one
/// already there. [`crate::errors::CREDENTIALS_LOCKED`] unless unlocked. The value is never
/// answered back or logged. A sign-in names the agent it is for, and is the file that agent's
/// own program wrote when the person signed in: invalid params for an agent the Dispatcher
/// can't give a sign-in to, or a file that isn't that agent's.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "credentials/set", response = CredentialResponse)]
pub struct SetCredentialRequest {
    pub name: String,
    pub kind: CredentialKind,
    pub value: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
}

impl std::fmt::Debug for SetCredentialRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SetCredentialRequest")
            .field("name", &self.name)
            .field("kind", &self.kind)
            .field("agent", &self.agent)
            .field("value", &"…")
            .finish()
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct CredentialResponse {
    pub credential: Credential,
}

/// `credentials/remove`: forget a credential, by name; answered while locked too.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "credentials/remove", response = Empty)]
pub struct RemoveCredentialRequest {
    pub name: String,
}

/// `credentials/renew`: renew a sign-in now by running its vendor's own program, save what it
/// wrote, and send every connected Host its new copy (ADR 0036).
/// [`crate::errors::CREDENTIALS_LOCKED`] unless unlocked; invalid params for anything that
/// isn't a sign-in.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "credentials/renew", response = CredentialResponse)]
pub struct RenewCredentialRequest {
    pub name: String,
}

/// What a Bot's current thread is doing, as the Dispatcher last saw it on the Bot's Host.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum BotState {
    /// Its thread runs a turn.
    Working,
    /// A pending request in its thread waits for the person.
    NeedsYou,
    /// Nothing runs: its thread is idle or not open, it has none yet, or the Dispatcher isn't
    /// connected to its Host.
    Idle,
}

/// One of a Bot's threads.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct BotThread {
    pub thread_id: ThreadId,
    /// When its Host started it.
    pub started_at: Timestamp,
    /// When a new thread took over from it; absent for the current one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<Timestamp>,
}

/// The colours a Bot's avatar is drawn on (WVE-223), by name: each client draws them in its own
/// theme's.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum BotColor {
    White,
    Brown,
    Red,
    Orange,
    Yellow,
    Green,
    Teal,
    Blue,
    Purple,
    Pink,
    Gray,
}

impl BotColor {
    /// Every colour, in the order a picker shows them.
    pub const ALL: [Self; 11] = [
        Self::White,
        Self::Brown,
        Self::Red,
        Self::Orange,
        Self::Yellow,
        Self::Green,
        Self::Teal,
        Self::Blue,
        Self::Purple,
        Self::Pink,
        Self::Gray,
    ];

    /// Its name on the wire.
    pub fn name(self) -> &'static str {
        match self {
            Self::White => "white",
            Self::Brown => "brown",
            Self::Red => "red",
            Self::Orange => "orange",
            Self::Yellow => "yellow",
            Self::Green => "green",
            Self::Teal => "teal",
            Self::Blue => "blue",
            Self::Purple => "purple",
            Self::Pink => "pink",
            Self::Gray => "gray",
        }
    }

    /// The colour `name` names on the wire.
    pub fn named(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|color| color.name() == name)
    }
}

/// The most bytes a Bot's emoji may take: room for one joined of several.
pub const MAX_BOT_EMOJI: usize = 64;

/// A named assistant the Dispatcher keeps (ADR 0028, WVE-118), whose work goes on in ordinary
/// threads, one at a time, on the one Host it names, in its home. Its prompts, from the person
/// through the Dispatcher and from its schedules, go into its current thread; a new thread takes
/// over when asked or daily, after the one before saves what it learned to the home. Its Host
/// learns nothing of it: its threads carry the labels `dispatcher` and `bot:<id>`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct Bot {
    /// `b-` and 20 hex digits.
    pub id: String,
    /// What it's shown as and named by, with its id: unique among the Dispatcher's Bots,
    /// ignoring case.
    pub name: String,
    /// Its avatar's emoji (feature `bots_avatar`); absent until it's given one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub emoji: Option<String>,
    /// The colour its avatar is drawn on; absent until it's given one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<BotColor>,
    pub agent_id: AgentId,
    /// The Host its threads run on, which it never leaves.
    pub host_id: String,
    /// What the Dispatcher calls that Host now.
    pub host_name: String,
    /// Whether the Dispatcher is connected to its Host now.
    pub connected: bool,
    /// Where its threads run and its memory files are, on its Host: absolute there, or under
    /// the Host's home as `~/…`.
    pub home: PathBuf,
    /// What its new threads answer permission requests by.
    pub policy: PermissionPolicy,
    /// The mode its new threads start in; the agent's configured one when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    /// A local time, `HH:MM` in `zone`, at which it starts a new thread each day, if its
    /// thread has had a turn since it started.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub new_thread_at: Option<String>,
    /// An IANA time zone, such as `Africa/Johannesburg`.
    pub zone: String,
    /// How long, in milliseconds, a pending request in its thread may wait for the person
    /// before its schedules pause.
    pub pause_after: u64,
    /// Its current thread; absent until the first prompt that reaches it starts one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread: Option<ThreadId>,
    /// Every thread it has had, oldest first, the current one last.
    #[serde(default)]
    pub threads: Vec<BotThread>,
    pub state: BotState,
    /// Since when a pending request in its current thread has waited for the person, as the
    /// Dispatcher saw it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub waiting_since: Option<Timestamp>,
    /// Why its schedules' occurrences are skipped, while they are: its thread has waited on
    /// the person longer than `pause_after`. It resumes by itself once the thread no longer
    /// waits.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub paused: Option<String>,
    /// A new thread is being started: prompts for it wait, oldest first, to go into that one.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub starting_thread: bool,
    pub created_at: Timestamp,
    /// When it was last changed with `bots/update`.
    pub updated_at: Timestamp,
    /// The Bot that made it, by id, when another Bot did (feature `bots_home`); absent for one
    /// the person added.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_by: Option<String>,
    /// That Bot's name now; absent once it's gone.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_by_name: Option<String>,
    /// A single-line preview of the Bot's last message (feature `bots_read`, WVE-265).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_message: Option<String>,
    /// When the Bot last produced a message (feature `bots_read`, WVE-265).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_message_at: Option<Timestamp>,
    /// When the person last read the Bot, synced across devices (feature `bots_read`, WVE-265).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_read_at: Option<Timestamp>,
}

/// `bots/list`: the Bots, by name.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "bots/list", response = ListBotsResponse)]
pub struct ListBotsRequest {}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct ListBotsResponse {
    pub bots: Vec<Bot>,
}

/// `bots/get`: one Bot, by id or name, ignoring case; invalid params for none.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "bots/get", response = BotResponse)]
pub struct GetBotRequest {
    pub bot: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct BotResponse {
    pub bot: Bot,
}

/// `bots/add`: a new Bot, with no thread yet: the first prompt that reaches it starts one in
/// its home. Invalid params, saying why, for an empty name or one of more than one line, a name
/// another Bot has ignoring case, a Host that hasn't joined, an empty agent, a home that is
/// neither whole nor under `~`, a time zone that doesn't parse, or a `newThreadAt` that isn't
/// `HH:MM`.
///
/// With feature `bots_home` (WVE-178), once those pass the Dispatcher has the Bot's Host make
/// the home with `repos/init`: a git repository of its own, with the Bot's first memory files,
/// `AGENTS.md` and `CLAUDE.md`, committed unless one of them is there already. The Bot is added
/// only once that's done, with the home as the Host gives it, whole, and the answer says what
/// making it did. Refused with `host_unavailable` while the Host isn't connected, and as invalid
/// params when the Host is too old to make one or refuses, saying why; no Bot is added then.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "bots/add", response = AddBotResponse)]
#[serde(rename_all = "camelCase")]
pub struct AddBotRequest {
    pub name: String,
    /// The Host, by id or name.
    pub host: String,
    pub agent_id: AgentId,
    /// Whole on the Host, or under its home as `~/…`; `~/bots/<name>` when absent, the name
    /// lowercased with a hyphen for each run of spaces or slash.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub home: Option<PathBuf>,
    /// What the Bot is for, in the person's words: its first `AGENTS.md` says so.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub job: Option<String>,
    /// Approving nothing, so what isn't approved waits for the person, when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub policy: Option<PermissionPolicy>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    /// `HH:MM`: a new thread daily, then, in `zone`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub new_thread_at: Option<String>,
    /// The Dispatcher's own time zone when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub zone: Option<String>,
    /// [`DEFAULT_PAUSE_AFTER`] when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pause_after: Option<u64>,
    /// Its avatar's emoji, checked as `bots/update` checks it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub emoji: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<BotColor>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct AddBotResponse {
    pub bot: Bot,
    /// What making its home on its Host did; absent from a Dispatcher without `bots_home`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub home: Option<InitRepositoryResponse>,
}

/// `bots/watch`: the Bots, as `bots/list` gives them; then a [`BotUpdatedNotification`]
/// whenever one is added or anything `bots/list` gives of it changes, and a
/// [`BotRemovedNotification`] when one is removed, until the connection ends or the client
/// sends `bots/unwatch` (feature `bots_watch`).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "bots/watch", response = ListBotsResponse)]
pub struct WatchBotsRequest {}

/// `bots/unwatch`: stop what `bots/watch` sends.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "bots/unwatch", response = Empty)]
pub struct UnwatchBotsRequest {}

/// `bots/updated`, to clients watching the Bots: one was added, or changed, as it lists now.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcNotification)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[notification(method = "bots/updated")]
pub struct BotUpdatedNotification {
    pub bot: Bot,
}

/// `bots/removed`, to clients watching the Bots: the Bot `bot`, by id, was removed, or its
/// Host was.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcNotification)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[notification(method = "bots/removed")]
pub struct BotRemovedNotification {
    pub bot: String,
}

/// `bots/update`: change what's given, all or none, checked as `bots/add` checks it. A policy
/// or mode applies to threads started from then on: an open thread keeps its own. `mode`,
/// `newThreadAt`, `emoji` and `color` are cleared with `null`. An `emoji` (feature
/// `bots_avatar`) is invalid params when it's empty, longer than [`MAX_BOT_EMOJI`] bytes, or has
/// a space, a letter or digit of ASCII, or a control character in it.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "bots/update", response = BotResponse)]
#[serde(rename_all = "camelCase")]
pub struct UpdateBotRequest {
    /// By id or name.
    pub bot: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub policy: Option<PermissionPolicy>,
    /// Change only the given policy fields atomically (wait_for_person). Mutually exclusive
    /// with a full policy replacement. An empty list removes automatic approvals.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approve: Option<Vec<ToolKind>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub otherwise: Option<Unapproved>,
    #[serde(
        default,
        deserialize_with = "nullable",
        skip_serializing_if = "Option::is_none"
    )]
    #[cfg_attr(feature = "schema", schemars(with = "Option<String>"))]
    pub mode: Option<Option<String>>,
    #[serde(
        default,
        deserialize_with = "nullable",
        skip_serializing_if = "Option::is_none"
    )]
    #[cfg_attr(feature = "schema", schemars(with = "Option<String>"))]
    pub new_thread_at: Option<Option<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub zone: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pause_after: Option<u64>,
    #[serde(
        default,
        deserialize_with = "nullable",
        skip_serializing_if = "Option::is_none"
    )]
    #[cfg_attr(feature = "schema", schemars(with = "Option<String>"))]
    pub emoji: Option<Option<String>>,
    #[serde(
        default,
        deserialize_with = "nullable",
        skip_serializing_if = "Option::is_none"
    )]
    #[cfg_attr(feature = "schema", schemars(with = "Option<BotColor>"))]
    pub color: Option<Option<BotColor>>,
}

/// A field an update leaves as it is when absent, clears when `null`, and sets otherwise.
fn nullable<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

/// `bots/remove`: forget a Bot, by id or name, its schedules and the prompts still waiting for
/// it. Its threads and its home stay on its Host.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "bots/remove", response = Empty)]
pub struct RemoveBotRequest {
    pub bot: String,
}

/// `bots/markRead`: record that the person has read the Bot's messages up to `readAt`, or up to
/// its latest message and the Dispatcher's clock when absent (feature `bots_read`, WVE-265).
/// Monotonic: never moves a Bot's `lastReadAt` backwards.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "bots/markRead", response = BotResponse)]
#[serde(rename_all = "camelCase")]
pub struct MarkBotReadRequest {
    /// By id or name, ignoring case.
    pub bot: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub read_at: Option<Timestamp>,
}

/// `bots/send`: a prompt for a Bot, by id or name, from a sender that isn't attached to its
/// thread, such as the CLI or a script. It's written down, as a delivery, and goes into the
/// Bot's current thread when first sent (queued there behind whatever runs), or starts its
/// first thread; while a new thread is being started, it waits for that one. With `key`, the
/// same key again names the same delivery and sends nothing more.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "bots/send", response = SentToBot)]
pub struct SendToBotRequest {
    pub bot: String,
    pub prompt: Vec<ContentBlock>,
    /// The sender's own name for this prompt, unique for the Bot.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct SentToBot {
    /// The delivery that carries the prompt, which its turn's origin names as its `id`.
    pub delivery_id: String,
    /// The Bot as it stands now: its current thread, if it has one yet, and whether a new
    /// one is being started.
    pub bot: Bot,
}

/// `bots/newThread`: start a Bot's new thread, by id or name. Prompts for it wait from now on;
/// once its current thread is idle, that thread is asked to save what's worth keeping to the
/// Bot's memory files, note itself in `threads/` in the home and commit; then a new thread
/// starts in the home, the old one names it as its successor, and the prompts that waited go
/// into it. Invalid params, saying why, for a Bot with no thread yet or one starting one
/// already.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "bots/newThread", response = BotResponse)]
pub struct NewBotThreadRequest {
    pub bot: String,
}

/// `dispatcher/join`, in the Host protocol: have the Host join the Dispatcher at `address` with
/// the code `hosts/offer` gave there, and keep a connection open to it from then on (ADR 0030).
/// Only clients on the Host's own computer may ask. A Host joins one Dispatcher: joining another
/// leaves the first.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "dispatcher/join", response = JoinDispatcherResponse)]
pub struct JoinDispatcherRequest {
    pub address: DispatcherAddress,
    pub code: String,
    /// What the Dispatcher calls this Host; the computer's name when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct JoinDispatcherResponse {
    pub dispatcher: JoinedDispatcher,
}

/// `dispatcher/leave`, in the Host protocol: forget the Dispatcher the Host joined and close the
/// connection to it, which tells the Dispatcher. Only clients on the Host's own computer may ask.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "dispatcher/leave", response = Empty)]
pub struct LeaveDispatcherRequest {}

/// The Dispatcher a Host joined, and its connection to it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct JoinedDispatcher {
    pub id: String,
    /// What the Dispatcher calls itself.
    pub name: String,
    pub address: DispatcherAddress,
    /// What the Dispatcher calls this Host.
    pub host_name: String,
    pub joined_at: Timestamp,
    /// Connected now.
    pub connected: bool,
    /// When it last connected.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connected_at: Option<Timestamp>,
    /// Why the last connection failed or closed, when it did.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub why: Option<String>,
}

/// A cloud machine the Dispatcher made (ADR 0036, WVE-238, WVE-239).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct CloudMachine {
    /// The provider's id for it.
    pub id: String,
    /// Its name with the provider, and the Host's with the Dispatcher.
    pub name: String,
    /// `"starting"`, `"running"`, `"stopped"`, `"gone"`, or a state of the provider's own.
    pub state: String,
    /// The container image the machine boots, when known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
}

/// Non-secret settings for cloud machines launched by the Dispatcher (ADR 0036, WVE-239).
/// Secrets (the Fly API token and Tailscale OAuth client secret) stay in `weave credentials`
/// and are referenced only by credential name here.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct MachineSettings {
    /// The Fly app that holds the machines, made in `flyOrg` if absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fly_app: Option<String>,
    /// The Fly organisation a new app goes in (`personal` by default).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fly_org: Option<String>,
    /// Where machines are made (`jnb` by default).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fly_region: Option<String>,
    /// Name of the `token` credential in `weave credentials` holding the Fly API token
    /// (`fly` by default).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fly_credential: Option<String>,
    /// Default container image launched machines boot (`scripts/host-image`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    /// Tailscale OAuth client ID (non-secret), paired with `tailscaleCredential` to mint
    /// single-use ephemeral keys. Absent when no tailnet key is minted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tailscale_client_id: Option<String>,
    /// Name of the `token` credential in `weave credentials` holding the Tailscale OAuth
    /// client secret (`tailscale` by default).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tailscale_credential: Option<String>,
    /// The tag minted Tailscale keys give their nodes (`tag:weave-host` by default).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tailscale_tag: Option<String>,
}

/// `machines/config`: read the Dispatcher's non-secret cloud machine settings. Works while
/// credentials are locked.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "machines/config", response = MachineSettingsResponse)]
pub struct GetMachineSettingsRequest {}

/// `machines/configure`: update the Dispatcher's non-secret cloud machine settings. Omitted
/// fields stay as they are; `null` clears a field back to unset/default.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "machines/configure", response = MachineSettingsResponse)]
#[serde(rename_all = "camelCase")]
pub struct UpdateMachineSettingsRequest {
    #[serde(
        default,
        deserialize_with = "nullable",
        skip_serializing_if = "Option::is_none"
    )]
    #[cfg_attr(feature = "schema", schemars(with = "Option<String>"))]
    pub fly_app: Option<Option<String>>,
    #[serde(
        default,
        deserialize_with = "nullable",
        skip_serializing_if = "Option::is_none"
    )]
    #[cfg_attr(feature = "schema", schemars(with = "Option<String>"))]
    pub fly_org: Option<Option<String>>,
    #[serde(
        default,
        deserialize_with = "nullable",
        skip_serializing_if = "Option::is_none"
    )]
    #[cfg_attr(feature = "schema", schemars(with = "Option<String>"))]
    pub fly_region: Option<Option<String>>,
    #[serde(
        default,
        deserialize_with = "nullable",
        skip_serializing_if = "Option::is_none"
    )]
    #[cfg_attr(feature = "schema", schemars(with = "Option<String>"))]
    pub fly_credential: Option<Option<String>>,
    #[serde(
        default,
        deserialize_with = "nullable",
        skip_serializing_if = "Option::is_none"
    )]
    #[cfg_attr(feature = "schema", schemars(with = "Option<String>"))]
    pub image: Option<Option<String>>,
    #[serde(
        default,
        deserialize_with = "nullable",
        skip_serializing_if = "Option::is_none"
    )]
    #[cfg_attr(feature = "schema", schemars(with = "Option<String>"))]
    pub tailscale_client_id: Option<Option<String>>,
    #[serde(
        default,
        deserialize_with = "nullable",
        skip_serializing_if = "Option::is_none"
    )]
    #[cfg_attr(feature = "schema", schemars(with = "Option<String>"))]
    pub tailscale_credential: Option<Option<String>>,
    #[serde(
        default,
        deserialize_with = "nullable",
        skip_serializing_if = "Option::is_none"
    )]
    #[cfg_attr(feature = "schema", schemars(with = "Option<String>"))]
    pub tailscale_tag: Option<Option<String>>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct MachineSettingsResponse {
    pub settings: MachineSettings,
}

/// `machines/list`: list the cloud machines weave made in the configured Fly app.
/// [`crate::errors::CREDENTIALS_LOCKED`] while credentials are locked.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "machines/list", response = ListMachinesResponse)]
pub struct ListMachinesRequest {}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct ListMachinesResponse {
    pub machines: Vec<CloudMachine>,
}

/// `machines/launch`: make a cloud machine using the Dispatcher's stored Fly and Tailscale
/// credentials, wait for its Host to join, and destroy the machine if it never joins.
/// [`crate::errors::CREDENTIALS_LOCKED`] while credentials are locked.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "machines/launch", response = LaunchMachineResponse)]
#[serde(rename_all = "camelCase")]
pub struct LaunchMachineRequest {
    /// What the Dispatcher calls the Host, and the provider the machine.
    pub name: String,
    /// Image override; uses configured `MachineSettings.image` when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cpus: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memory_mb: Option<u32>,
    /// Persistent volume size in GB (0 for none; 1 by default).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state_gb: Option<u32>,
    /// Seconds to wait for the Host to join before destroying the machine (240 by default).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wait_secs: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct LaunchMachineResponse {
    pub machine: CloudMachine,
    pub host: DispatcherHost,
    /// Milliseconds from offering the join code to the Host being connected.
    pub took_ms: u64,
}

/// `machines/destroy`: destroy a cloud machine weave made (and its volume), and remove its Host
/// from the Dispatcher. [`crate::errors::CREDENTIALS_LOCKED`] while credentials are locked.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "machines/destroy", response = DestroyMachineResponse)]
pub struct DestroyMachineRequest {
    /// The machine's id or name.
    pub machine: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct DestroyMachineResponse {
    pub machine: CloudMachine,
    /// Whether a Host of that name was also removed from the Dispatcher.
    pub host_removed: bool,
}

/// `machines/update`: update a cloud machine weave made to a new image in place (preserving its
/// volume, Host identity and Tailscale state), and wait for its Host to reconnect.
/// [`crate::errors::CREDENTIALS_LOCKED`] while credentials are locked.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "machines/update", response = UpdateMachineResponse)]
#[serde(rename_all = "camelCase")]
pub struct UpdateMachineRequest {
    /// The machine's id or name.
    pub machine: String,
    /// Image override; uses configured `MachineSettings.image` when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    /// Seconds to wait for the Host to reconnect after updating (240 by default).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wait_secs: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct UpdateMachineResponse {
    pub machine: CloudMachine,
    pub host: DispatcherHost,
    /// Milliseconds from starting the image update to the Host being reconnected.
    pub took_ms: u64,
}

/// Default automatic polling interval for dotfiles (`git ls-remote`), in seconds.
pub const DEFAULT_DOTFILES_POLL_SECS: u64 = 60;

/// Configured dotfiles source and latest fetch state on the Dispatcher (ADR 0037, WVE-243).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct DotfilesSettings {
    /// Git repository URL to pull from; absent when dotfiles sync isn't configured.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
    /// Canonical remote identity (e.g. `github.com/owner/repo`), matched against Hosts' local
    /// checkouts in `auto` mode.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote: Option<String>,
    /// Branch tracked in `repo` (`main` by default).
    pub branch: String,
    /// Name of a `token` credential in `weave credentials` used to fetch a private repository.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub git_credential: Option<String>,
    /// How often the Dispatcher checks `git ls-remote`, in seconds; `0` disables polling.
    pub poll_interval_secs: u64,
    /// Latest commit SHA fetched into the Dispatcher's mirror.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit: Option<String>,
    /// When the mirror last successfully fetched `commit`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fetched_at: Option<Timestamp>,
    /// Why the latest fetch failed, if it did.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fetch_error: Option<String>,
}

impl Default for DotfilesSettings {
    fn default() -> Self {
        Self {
            repo: None,
            remote: None,
            branch: "main".to_owned(),
            git_credential: None,
            poll_interval_secs: DEFAULT_DOTFILES_POLL_SECS,
            commit: None,
            fetched_at: None,
            fetch_error: None,
        }
    }
}

/// One Host's dotfiles mode and last reported sync state.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct DotfilesHostStatus {
    pub host_id: String,
    pub host_name: String,
    pub connected: bool,
    pub configured_mode: DotfilesMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_mode: Option<DotfilesActiveMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_path: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub dirty: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ahead: Option<u32>,
    #[serde(default)]
    pub linked: u32,
    #[serde(default)]
    pub removed: u32,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub conflicts: Vec<DotfilesConflict>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub synced_at: Option<Timestamp>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Current dotfiles configuration, latest mirror commit, and every Host's status.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct DotfilesStatus {
    pub settings: DotfilesSettings,
    #[serde(default)]
    pub hosts: Vec<DotfilesHostStatus>,
}

/// `dotfiles/status`: read the dotfiles configuration and every Host's sync state.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "dotfiles/status", response = DotfilesStatus)]
pub struct DotfilesStatusRequest {}

/// `dotfiles/set`: configure (or update) the dotfiles repository on the Dispatcher and fetch +
/// sync connected Hosts right away.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "dotfiles/set", response = DotfilesStatus)]
#[serde(rename_all = "camelCase")]
pub struct SetDotfilesRequest {
    pub repo: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(
        default,
        deserialize_with = "nullable",
        skip_serializing_if = "Option::is_none"
    )]
    #[cfg_attr(feature = "schema", schemars(with = "Option<String>"))]
    pub git_credential: Option<Option<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub poll_interval_secs: Option<u64>,
}

/// `dotfiles/clear`: remove the dotfiles configuration and have synced Hosts unlink their
/// weave-managed symlinks (leaving `local` Hosts untouched).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "dotfiles/clear", response = DotfilesStatus)]
pub struct ClearDotfilesRequest {}

/// `dotfiles/sync`: fetch from git immediately and push updates to all connected Hosts.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "dotfiles/sync", response = DotfilesStatus)]
pub struct SyncDotfilesRequest {}

/// `dotfiles/setHost`: override a single Host's dotfiles mode (`auto`, `sync`, `local`, `off`)
/// and sync that Host immediately if connected.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "dotfiles/setHost", response = DotfilesStatus)]
#[serde(rename_all = "camelCase")]
pub struct SetDotfilesHostRequest {
    /// Host id or name.
    pub host: String,
    pub mode: DotfilesMode,
}

/// Categories a person can configure independently.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum NotificationKind {
    Permission,
    Question,
    Review,
    Failure,
    Authentication,
    Outage,
    Connector,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum NotificationMode {
    Off,
    Inbox,
    Alerts,
}

/// Replace one category's override. Omitted fields inherit independently.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NotificationPreference {
    /// `global`, a Project ID or a Bot ID.
    pub scope: String,
    pub kind: NotificationKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<NotificationMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grace_seconds: Option<u32>,
}

/// Dispatcher-owned notice. Only `inbox/get` includes the private reason.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct InboxNotice {
    pub id: String,
    pub kind: NotificationKind,
    pub created_at: Timestamp,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<ThreadId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subject: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alert_at: Option<Timestamp>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seen_at: Option<Timestamp>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_at: Option<Timestamp>,
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "inbox/setPreference", response = Empty)]
pub struct SetNotificationPreferenceRequest {
    pub preference: NotificationPreference,
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "inbox/dismiss", response = Empty)]
pub struct DismissNoticeRequest {
    pub id: String,
}

/// A request that needs the person. Check the same pending ID on the Host before answering.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct InboxItem {
    pub id: String,
    pub host_id: String,
    pub request: PendingSummary,
    /// Earliest alert time, absent for inbox-only delivery.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alert_at: Option<Timestamp>,
    /// The Dispatcher has a current watch on this Host. A disconnected Host can still have work.
    pub live: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seen_at: Option<Timestamp>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_at: Option<Timestamp>,
    /// Absent when the request went away while disconnected and the outcome is unknown.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolution: Option<Resolution>,
}

/// Apple issues independent device tokens for each environment.
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum PushEnvironment {
    Sandbox,
    Production,
}

/// `push/register` replaces this authenticated device's registration. Omit the
/// token to unregister. The client cannot choose a device ID or a generation.
#[derive(Clone, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "push/register", response = Empty)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RegisterPushRequest {
    pub topic: String,
    pub environment: PushEnvironment,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
}

impl std::fmt::Debug for RegisterPushRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RegisterPushRequest")
            .finish_non_exhaustive()
    }
}

/// `push/configure` installs a provider key over the local socket only.
/// Omit the key to disable delivery and forget the encrypted key.
#[derive(Clone, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "push/configure", response = Empty)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConfigurePushRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<PushKey>,
}

#[derive(Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PushKey {
    pub team_id: String,
    pub key_id: String,
    pub private_key: String,
}

impl std::fmt::Debug for ConfigurePushRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ConfigurePushRequest")
            .finish_non_exhaustive()
    }
}

/// `inbox/list`: all outstanding requests, unseen and seen.
#[derive(Clone, Debug, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "inbox/list", response = ListInboxResponse)]
pub struct ListInboxRequest {}

#[derive(Clone, Debug, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct ListInboxResponse {
    pub items: Vec<InboxItem>,
    #[serde(default)]
    pub notices: Vec<InboxNotice>,
    #[serde(default)]
    pub preferences: Vec<NotificationPreference>,
}

/// `inbox/get`: resolve an opaque reference, including a recently closed item.
#[derive(Clone, Debug, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "inbox/get", response = InboxItemResponse)]
pub struct GetInboxItemRequest {
    pub id: String,
}

/// `inbox/markSeen`: the person saw this particular request in the foreground.
#[derive(Clone, Debug, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "inbox/markSeen", response = InboxItemResponse)]
pub struct MarkInboxSeenRequest {
    pub id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct InboxItemResponse {
    /// Absent for an unknown or forgotten ID.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub item: Option<InboxItem>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notice: Option<InboxNotice>,
}

/// `inbox/watch`: list now and invalidate on changes until unwatch or disconnect.
#[derive(Clone, Debug, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "inbox/watch", response = ListInboxResponse)]
pub struct WatchInboxRequest {}

#[derive(Clone, Debug, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "inbox/unwatch", response = Empty)]
pub struct UnwatchInboxRequest {}

/// `inbox/changed`: refresh with inbox/list. Several changes can share one refresh.
#[derive(Clone, Debug, Serialize, Deserialize, JsonRpcNotification)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[notification(method = "inbox/changed")]
pub struct InboxChangedNotification {}

/// `threads/resolve`: locate the single authority for a Thread. Old IDs are
/// meaningful only on the original Host. A supplied Host is always checked.
#[derive(Clone, Debug, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "threads/resolve", response = ThreadAuthority)]
#[serde(rename_all = "camelCase")]
pub struct ResolveThreadRequest {
    pub thread_id: ThreadId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_id: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ThreadAuthority {
    pub thread_id: ThreadId,
    pub host_id: String,
    pub runtime_version: u32,
}

/// Advertised only with explicitly provisioned Durable Object placements.
pub const NATIVE_THREADS: &str = "nativeThreadsV2";
pub const NATIVE_TRIGGERS: &str = "nativeTriggersV1";
pub const NATIVE_DIRECTORY: &str = "nativeDirectoryV1";
pub const DIRECTORY_ROUTE: &str = "runtime:durable:directory";
pub const DURABLE_PLACEMENT: &str = "durablePlacementV1";

#[derive(Clone, Debug, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "threads/placements", response = ThreadPlacements)]
pub struct ThreadPlacementsRequest {}

#[derive(Clone, Debug, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct ThreadPlacements {
    pub destinations: Vec<DurableDestination>,
    pub threads: Vec<DurableThread>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct DurableDestination {
    pub compute_host_id: String,
    pub available: u32,
}

/// A route to the authority and the separate Host authorized for its operations.
#[derive(Clone, Debug, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct DurableThread {
    pub authority: ThreadAuthority,
    pub compute_host_id: String,
    pub name: String,
}

/// Retry a lost reply with the original key. A closed Thread is never reused.
#[derive(Clone, Debug, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "threads/createDurable", response = DurableThread)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateDurableThreadRequest {
    pub compute_host_id: String,
    pub name: String,
    pub key: String,
}
