//! JSON-RPC 2.0 for Weave's machine connections. One driver orders dispatch
//! and writes for each connection. Slow requests run outside dispatch.
mod connection;
mod transport;

pub use connection::Builder;
pub use connection::ConnectionTo;
pub use connection::Responder;
pub use transport::Transport;

use serde::Deserialize;
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;

pub trait Role: Copy + Send + Sync + 'static {
    type Counterpart: Role<Counterpart = Self>;
}

pub trait JsonRpcMessage: Serialize + DeserializeOwned + Send + 'static {
    const METHOD: &'static str;
    fn method(&self) -> &str {
        Self::METHOD
    }
}
pub trait JsonRpcRequest: JsonRpcMessage {
    type Response: Serialize + DeserializeOwned + Send + 'static;
}
pub trait JsonRpcNotification: JsonRpcMessage {}

#[macro_export]
macro_rules! request {
    ($request:ty, $method:literal, $response:ty) => {
        impl $crate::JsonRpcMessage for $request {
            const METHOD: &'static str = $method;
        }
        impl $crate::JsonRpcRequest for $request {
            type Response = $response;
        }
    };
}

#[macro_export]
macro_rules! notification {
    ($notification:ty, $method:literal) => {
        impl $crate::JsonRpcMessage for $notification {
            const METHOD: &'static str = $method;
        }
        impl $crate::JsonRpcNotification for $notification {}
    };
}

/// Local transport failures are distinguished from identical errors sent by peers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Error {
    pub code: i32,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
    #[serde(skip)]
    disconnected: bool,
}

impl Error {
    pub fn new(code: i32, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            data: None,
            disconnected: false,
        }
    }
    pub fn data(mut self, value: impl Into<Value>) -> Self {
        self.data = Some(value.into());
        self
    }
    pub fn internal_error() -> Self {
        Self::new(-32603, "Internal error")
    }
    pub fn invalid_request() -> Self {
        Self::new(-32600, "Invalid request")
    }
    pub fn method_not_found() -> Self {
        Self::new(-32601, "Method not found")
    }
    pub fn invalid_params() -> Self {
        Self::new(-32602, "Invalid params")
    }
    pub fn request_cancelled() -> Self {
        Self::new(-32800, "Request cancelled")
    }
    pub fn is_disconnected(&self) -> bool {
        self.disconnected
    }
    fn closed() -> Self {
        Self {
            disconnected: true,
            ..Self::new(-32603, "Connection closed")
        }
    }
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)?;
        if let Some(Value::String(detail)) = &self.data {
            write!(f, ": {detail}")?;
        }
        Ok(())
    }
}
impl std::error::Error for Error {}
