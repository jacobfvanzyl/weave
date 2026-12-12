//! The streams a client opens beside its connection, each a WebSocket of its own: a terminal's
//! (`weave-terminal`, [`crate::terminals::stream`]) and a window's (`weave-screen`,
//! [`crate::screens::stream`]). A local client opens them on the Host's stream socket,
//! `terminals.sock` beside its own ([`serve_local`]), choosing which by the subprotocol it asks
//! for; a device opens them on a connection the Dispatcher carries (`dispatcher.rs`), choosing by
//! the stream it names there. Both open with a ticket the device got on its connection.

use std::sync::Arc;
use std::time::Duration;

use futures::SinkExt as _;
use futures::StreamExt as _;
use serde::de::DeserializeOwned;
use tokio::io::AsyncRead;
use tokio::io::AsyncWrite;
use tokio::net::UnixListener;
use tokio::net::UnixStream;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Message as Frame;
use tokio_tungstenite::tungstenite::handshake::server::ErrorResponse;
use tokio_tungstenite::tungstenite::handshake::server::Request;
use tokio_tungstenite::tungstenite::handshake::server::Response;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::http::StatusCode;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use weave_host_protocol::screens::stream::SUBPROTOCOL as SCREEN_SUBPROTOCOL;
use weave_host_protocol::terminals::stream::SUBPROTOCOL as TERMINAL_SUBPROTOCOL;
use weave_remote::websocket::RemoteConfig;

use crate::Shared;

/// What a stream's WebSocket runs over: a Unix connection on the stream socket, or one the Host
/// opened to the Dispatcher, over TCP or its socket.
pub(crate) trait Transport: AsyncRead + AsyncWrite + Unpin + Send + 'static {}

impl<T: AsyncRead + AsyncWrite + Unpin + Send + 'static> Transport for T {}

/// Accepts local clients' streams on `listener`, the Host's stream socket, until the Host stops:
/// the same WebSockets as the Dispatcher carries, from peers of the Host's own user only.
pub(crate) async fn serve_local(shared: Arc<Shared>, listener: UnixListener) {
    let owner = crate::socket::owner(&listener);
    let config = Arc::new(RemoteConfig::default());
    let mut stop = shared.stop.subscribe();
    loop {
        tokio::select! {
            accepted = listener.accept() => match accepted {
                Ok((stream, _)) => {
                    if !matches!(crate::socket::peer(&stream, owner), crate::socket::Peer::Owner) {
                        tracing::warn!("refused a stream from another user");
                        continue;
                    }
                    let shared = Arc::clone(&shared);
                    let config = Arc::clone(&config);
                    tokio::spawn(async move { local(shared, stream, config).await });
                }
                Err(error) => tracing::warn!(%error, "accepting a stream failed"),
            },
            changed = stop.changed() => {
                if changed.is_err() || *stop.borrow() {
                    break;
                }
            }
        }
    }
}

/// The streams the Host serves, by subprotocol: a terminal's when it has terminals, a window's
/// when it has screens.
fn offered(shared: &Shared) -> Vec<&'static str> {
    let mut offered = Vec::new();
    if shared.terminals.is_some() {
        offered.push(TERMINAL_SUBPROTOCOL);
    }
    if shared.screens.is_some() {
        offered.push(SCREEN_SUBPROTOCOL);
    }
    offered
}

/// One local client's stream: the upgrade, which must ask for a subprotocol the Host serves, then
/// that stream.
async fn local(shared: Arc<Shared>, stream: UnixStream, config: Arc<RemoteConfig>) {
    let offered = offered(&shared);
    let mut chosen = None;
    // tungstenite's upgrade callback returns its HTTP response as the error, unboxed.
    #[allow(clippy::result_large_err)]
    let callback = |request: &Request, mut response: Response| {
        let asked = request
            .headers()
            .get_all("Sec-WebSocket-Protocol")
            .iter()
            .filter_map(|value| value.to_str().ok())
            .flat_map(|value| value.split(','))
            .map(str::trim)
            .find_map(|asked| offered.iter().copied().find(|offered| *offered == asked));
        let Some(protocol) = asked else {
            let mut refusal = ErrorResponse::new(Some(format!(
                "ask for one of the subprotocols {}",
                offered.join(", ")
            )));
            *refusal.status_mut() = StatusCode::BAD_REQUEST;
            return Err(refusal);
        };
        chosen = Some(protocol);
        response
            .headers_mut()
            .insert("Sec-WebSocket-Protocol", HeaderValue::from_static(protocol));
        Ok(response)
    };
    let socket = match tokio_tungstenite::accept_hdr_async(stream, callback).await {
        Ok(socket) => socket,
        Err(error) => {
            tracing::debug!(%error, "a local stream's upgrade failed");
            return;
        }
    };
    match chosen {
        Some(TERMINAL_SUBPROTOCOL) => {
            crate::terminals::stream::serve(shared, socket, config, None).await;
        }
        Some(SCREEN_SUBPROTOCOL) => {
            crate::screens::stream::serve(shared, socket, config, None).await
        }
        _ => {}
    }
}

/// The client's first text frame, if it's a `T`.
pub(crate) async fn first<S: Transport, T: DeserializeOwned>(
    socket: &mut WebSocketStream<S>,
) -> Option<T> {
    while let Some(frame) = socket.next().await {
        match frame.ok()? {
            Frame::Text(text) => return serde_json::from_str(&text).ok(),
            Frame::Ping(_) | Frame::Pong(_) => {}
            _ => return None,
        }
    }
    None
}

/// Closes `socket` with `code`, giving up after a few seconds.
pub(crate) async fn close<S: Transport>(socket: &mut WebSocketStream<S>, code: u16, reason: &str) {
    let frame = CloseFrame {
        code: CloseCode::from(code),
        reason: reason.to_owned().into(),
    };
    let _ = tokio::time::timeout(
        Duration::from_secs(5),
        socket.send(Frame::Close(Some(frame))),
    )
    .await;
}
