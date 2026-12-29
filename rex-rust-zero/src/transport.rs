//! Only this adapter knows how to locate and authenticate to the desktop server.
use crate::Error;
use crate::Result;
use percent_encoding::percent_decode_str;
use serde::Deserialize;
use std::path::PathBuf;
use tokio::io::AsyncRead;
use tokio::io::AsyncWrite;
use tokio_tungstenite::WebSocketStream;

#[derive(Clone, Copy)]
pub enum Channel {
    Control,
    Data,
}

impl Channel {
    pub fn protocol(self) -> &'static str {
        match self {
            Self::Control => "rex.control.v1",
            Self::Data => "rex.data.terminal.v1",
        }
    }

    pub fn path(self) -> &'static str {
        match self {
            Self::Control => "/api/control",
            Self::Data => "/api/data",
        }
    }
}

/// Supply two authenticated WebSockets to the same server. The route owns
/// upgrade headers, trust and protocol negotiation. No ticket in the URL.
pub trait Route {
    type Io: AsyncRead + AsyncWrite + Unpin + Send;
    fn platform(&self) -> &'static str {
        "other"
    }

    fn open(
        &self,
        channel: Channel,
    ) -> impl Future<Output = Result<WebSocketStream<Self::Io>>> + Send;
}

#[derive(Deserialize)]
struct Location {
    endpoint: String,
}

pub struct Desktop(PathBuf);

impl Desktop {
    fn parse(location: Location) -> Result<Self> {
        let raw = location
            .endpoint
            .strip_prefix("unix://")
            .filter(|path| path.starts_with('/') && !path.contains(['?', '#']))
            .ok_or(Error::Discovery)?;
        let path = percent_decode_str(raw)
            .decode_utf8()
            .map_err(|_| Error::Discovery)?;
        Ok(Self(PathBuf::from(path.as_ref())))
    }

    #[cfg(unix)]
    pub async fn discover() -> Result<Self> {
        let mut cmd = tokio::process::Command::new("rex");
        cmd.kill_on_drop(true)
            .args(["whoami", "--autostart=false", "--json"]);
        let output = crate::bounded(cmd.output())
            .await?
            .map_err(|_| Error::Discovery)?;
        if !output.status.success() {
            return Err(Error::Discovery);
        }
        Self::parse(serde_json::from_slice(&output.stdout).map_err(|_| Error::Discovery)?)
    }
}

#[cfg(unix)]
impl Route for Desktop {
    type Io = tokio::net::UnixStream;

    fn platform(&self) -> &'static str {
        if cfg!(target_os = "macos") {
            "macos"
        } else {
            "other"
        }
    }

    async fn open(&self, channel: Channel) -> Result<WebSocketStream<Self::Io>> {
        use tokio_tungstenite::tungstenite::client::IntoClientRequest;
        use tokio_tungstenite::tungstenite::http::header::SEC_WEBSOCKET_PROTOCOL;

        let io = tokio::net::UnixStream::connect(&self.0)
            .await
            .map_err(|_| Error::Transport)?;
        let url = format!("ws://localhost{}", channel.path());
        let mut request = url.into_client_request()?;
        request.headers_mut().insert(
            SEC_WEBSOCKET_PROTOCOL,
            tokio_tungstenite::tungstenite::http::HeaderValue::from_static(channel.protocol()),
        );
        let (ws, response) = tokio_tungstenite::client_async(request, io).await?;
        if response
            .headers()
            .get(SEC_WEBSOCKET_PROTOCOL)
            .and_then(|v| v.to_str().ok())
            != Some(channel.protocol())
        {
            return Err(Error::Protocol("WebSocket subprotocol"));
        }
        Ok(ws)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_only() {
        let parse = |s: &str| Desktop::parse(Location { endpoint: s.into() }).map(|d| d.0);
        assert_eq!(parse("unix:///a%20b").ok(), Some(PathBuf::from("/a b")));
        for url in ["unix://host/file", "https://host", "unix:///a?ticket=x"] {
            assert!(parse(url).is_err());
        }
    }
}
