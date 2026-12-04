//! `host/hello`: the first request on every connection. Until it succeeds, the Host answers
//! every other request with [`crate::errors::UNAUTHENTICATED`].

use std::path::PathBuf;

use agent_client_protocol::JsonRpcRequest;
use agent_client_protocol::JsonRpcResponse;
use serde::Deserialize;
use serde::Serialize;

use crate::Timestamp;
use crate::VersionRange;
use crate::devices::DeviceId;
use crate::devices::DeviceInfo;
use crate::devices::NewDevice;

/// The Host's name for a connection, in messages about who did what. It means nothing once
/// the connection ends.
pub type ClientId = String;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "host/hello", response = HelloResponse)]
#[serde(rename_all = "camelCase")]
pub struct HelloRequest {
    /// The major versions the client speaks.
    pub protocol: VersionRange,
    pub client: ClientInfo,
    pub auth: Auth,
    #[serde(default)]
    pub capabilities: ClientCapabilities,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ClientInfo {
    /// What the client is, such as `weave-tui`.
    pub name: String,
    pub version: String,
}

/// How a connection authenticates. The Dispatcher's own hello takes it too
/// ([`crate::dispatcher::DispatcherHelloRequest`]), where a device pairs and proves its key, and
/// the CLI on a computer whose Host joined it proves that Host's key with `host`; a Host takes
/// only `local`, the Dispatcher it joined proving its key with `device`, and `dispatcher`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(tag = "method", rename_all = "camelCase")]
pub enum Auth {
    /// The socket's peer is the Host's own user. Only on the Unix socket and in-process.
    Local,
    /// Reserved, and refused everywhere; the next major version removes it.
    Token { token: String },
    /// A paired device's signature of the connection's challenge. To a Host, only the Dispatcher
    /// it joined says it, on the connection the Host opened to it, signing its
    /// [`ChallengeRequest`] as [`crate::devices::auth_message`] spells it.
    /// To the Dispatcher, a device it paired with, as
    /// [`crate::dispatcher::dispatcher_auth_message`] spells it.
    #[serde(rename_all = "camelCase")]
    Device {
        device_id: DeviceId,
        /// The DER-encoded ECDSA P-256 SHA-256 signature, in unpadded base64url.
        signature: String,
    },
    /// A device pairing with the Dispatcher, on its WebSocket, with the code `weave pair`
    /// showed. The connection is that device's from then on. Hosts refuse it: they pair with
    /// nothing (WVE-197).
    Pair { code: String, device: NewDevice },
    /// The device the Dispatcher named in `dispatcher/carry` (ADR 0030, WVE-195), on a
    /// connection the Host opened to the Dispatcher to carry that device's: only there.
    Dispatcher,
    /// To the Dispatcher only, on its WebSocket: a client on the computer of a Host that joined
    /// it, proving that Host's key (WVE-260) by signing the connection's challenge as
    /// [`crate::dispatcher::dispatcher_host_auth_message`] spells it. It may ask what a paired
    /// device may. Hosts refuse it.
    #[serde(rename_all = "camelCase")]
    Host {
        host_id: String,
        /// The DER-encoded ECDSA P-256 SHA-256 signature, in unpadded base64url.
        signature: String,
    },
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ClientCapabilities {
    /// The client can run an agent's sign-in command in a terminal on the Host's computer.
    /// Only local clients may say so.
    #[serde(default)]
    pub terminal_sign_in: bool,
    /// The client tools ([`crate::tools`]) this client runs on its device.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub client_tools: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct HelloResponse {
    /// The version this connection speaks: the highest both ends do.
    pub protocol: u32,
    pub client_id: ClientId,
    pub host: HostInfo,
    /// Optional parts of the protocol this Host supports.
    #[serde(default)]
    pub features: Vec<String>,
    pub acp: AcpInfo,
    /// The device a remote client connected as: the one the Dispatcher named for a connection
    /// it carries, or the Dispatcher itself on the Host's own connection to it. None for a local
    /// client.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device: Option<DeviceInfo>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct HostInfo {
    /// The Host's own id, which stays the same across restarts, so clients tell Hosts apart.
    #[serde(default)]
    pub id: String,
    pub version: String,
    pub pid: u32,
    pub started_at: Timestamp,
    /// Configured default root directory for cloning Projects (`[host] projects_root`), if set.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub projects_root: Option<PathBuf>,
}

/// Which ACP payloads to expect.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct AcpInfo {
    /// The ACP protocol version the Host speaks to agents.
    pub protocol_version: u16,
    /// Unstable ACP features the Host may pass through, such as `subagents`.
    #[serde(default)]
    pub unstable: Vec<String>,
}

/// `host/challenge`: what the Dispatcher a Host joined signs in its `host/hello`. Only on the
/// connection the Host opened to it, before hello.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, JsonRpcRequest)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[request(method = "host/challenge", response = ChallengeResponse)]
pub struct ChallengeRequest {}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonRpcResponse)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ChallengeResponse {
    /// The Host's id, which the Dispatcher checks is the Host that joined it.
    pub host_id: String,
    /// 32 random bytes, in unpadded base64url, good for one hello on this connection.
    pub nonce: String,
    pub expires_at: Timestamp,
}
