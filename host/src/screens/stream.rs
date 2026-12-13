//! A window's stream (spec, "The screen stream"): a WebSocket of its own, with subprotocol
//! `weave-screen`, on the Host's stream socket for local clients ([`crate::streams`]), or on a
//! connection the Dispatcher carries for the device the Dispatcher named, whose ticket it must be.
//!
//! The client's first text frame names a ticket `screens/attach` gave its device, the Block's size
//! in pixels, the codecs it decodes, and whether it asks for the window on a display of its own,
//! with its pixels per CSS pixel. The stream joins the window's capture, starting one if none
//! runs, and is sent what its outbox holds: where the window is and the latest FORMAT, then
//! frames from the next keyframe on, and the window's changes. Resizes and keyframe requests go
//! the other way.

use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

use futures::SinkExt as _;
use futures::StreamExt as _;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Message as Frame;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use weave_host_protocol::screens::ScreenSize;
use weave_host_protocol::screens::stream::CLOSE_FAILED;
use weave_host_protocol::screens::stream::CLOSE_TICKET;
use weave_host_protocol::screens::stream::ClientMessage;
use weave_host_protocol::screens::stream::Message;
use weave_host_protocol::screens::stream::Open;
use weave_host_protocol::screens::stream::Opened;
use weave_remote::websocket::RemoteConfig;

use super::JoinError;
use super::Screens;
use super::capture::Capture;
use super::capture::First;
use super::capture::Fit;
use super::capture::Out;
use super::capture::Outbox;
use crate::Shared;
use crate::streams::Transport;
use crate::streams::close;
use crate::streams::first;

/// The smallest and largest side a client may ask for, in pixels.
const MIN_SIDE: u32 = 2;
const MAX_SIDE: u32 = 16_384;
/// The fewest and most device pixels per CSS pixel the helper takes.
const MIN_SCALE: f64 = 1.0;
const MAX_SCALE: f64 = 4.0;
/// A suspended viewer can leave the socket open and stop reading. A blocked write
/// prevents the ping loop from noticing, so every write has a deadline of its own.
const WRITE_TIMEOUT: Duration = Duration::from_secs(5);

/// A cancelled write may have partially sent a frame. Drop this stream immediately
/// on failure so its capture, control and any moved windows are released.
async fn send_frame<S: futures::Sink<Frame> + Unpin>(sink: &mut S, frame: Frame) -> Option<()> {
    tokio::time::timeout(WRITE_TIMEOUT, sink.send(frame))
        .await
        .ok()?
        .ok()
}

/// Serves one window's stream until either end closes it, or the capture ends. `carried` is the
/// device a stream the Dispatcher carries is for, which its ticket must be.
pub(crate) async fn serve<T: Transport>(
    shared: Arc<Shared>,
    mut socket: WebSocketStream<T>,
    config: Arc<RemoteConfig>,
    carried: Option<String>,
) {
    let Some(screens) = shared.screens.clone() else {
        close(&mut socket, CLOSE_TICKET, "this Host has no screens").await;
        return;
    };
    let open =
        match tokio::time::timeout(config.hello_deadline, first::<_, Open>(&mut socket)).await {
            Ok(Some(open)) => open,
            _ => {
                close(&mut socket, CLOSE_TICKET, "say which ticket first").await;
                return;
            }
        };
    let mut ticket = match screens.tickets.take(&open.ticket, carried.as_deref()) {
        Ok(ticket) => ticket,
        Err(why) => {
            close(&mut socket, CLOSE_TICKET, why).await;
            return;
        }
    };
    let window = &mut ticket.window;
    let stream = shared.next_client.fetch_add(1, Ordering::Relaxed);
    // A stream for input alone takes the size the window is captured at, so it resizes nothing.
    let fit = match open.input_only.then(|| screens.running_fit(window.id)) {
        Some(Some(fit)) => fit,
        _ => bounded(open.size, open.scale),
    };
    // A desktop has no previous dimensions until the first stream has chosen a size.
    if window.id == 0 {
        window.scale = fit.scale.unwrap_or(1.0);
        window.width = super::points(f64::from(fit.size.width) / window.scale);
        window.height = super::points(f64::from(fit.size.height) / window.scale);
    }
    // Surfaces are for a client on the Host's computer: never through the Dispatcher.
    let surfaces = open.surfaces && carried.is_none();
    let joined = match screens
        .join(
            &shared.sessions,
            &ticket,
            &open.codecs,
            open.own_display,
            First {
                stream,
                fit,
                surfaces,
            },
        )
        .await
    {
        Ok(joined) => joined,
        Err(JoinError::Stopping) => {
            // The last view is still parking or returning windows. The client
            // backs off and obtains a fresh ticket after END.
            close(
                &mut socket,
                u16::from(CloseCode::Again),
                "The Mac is finishing the previous view.",
            )
            .await;
            return;
        }
        Err(JoinError::Failed(message)) => {
            tracing::info!(window = ticket.window.id, %message, "a screen stream couldn't join");
            let text = serde_json::to_string(&Message::Error { message }).unwrap_or_default();
            if send_frame(&mut socket, Frame::text(text)).await.is_some() {
                close(&mut socket, CLOSE_FAILED, "").await;
            }
            return;
        }
    };
    // Leaves however the stream ends, dropped too, as when the Host leaves the Dispatcher that
    // carries it, so a capture never runs for nobody.
    let attached = Attached {
        screens,
        capture: joined.capture,
        stream,
    };
    let opened = Opened {
        window: joined.window,
        codec: attached.capture.codec,
    };
    let text = serde_json::to_string(&opened).unwrap_or_default();
    if send_frame(&mut socket, Frame::text(text)).await.is_some() {
        let code = relay(
            socket,
            &attached.capture,
            &joined.outbox,
            stream,
            config.ping_interval,
        )
        .await;
        if let Some(code) = code {
            tracing::debug!(code, "a screen stream closed");
        }
    }
}

/// A stream joined to its window's capture, which it leaves when dropped.
struct Attached {
    screens: Arc<Screens>,
    capture: Arc<Capture>,
    stream: u64,
}

impl Drop for Attached {
    fn drop(&mut self) {
        self.screens.leave(&self.capture, self.stream);
    }
}

/// Sends the outbox and takes the client's messages until either end closes; the close code
/// sent, if any.
async fn relay<T: Transport>(
    socket: WebSocketStream<T>,
    capture: &Capture,
    outbox: &Outbox,
    stream: u64,
    ping_interval: Duration,
) -> Option<u16> {
    let (mut sink, mut frames) = socket.split();
    let mut pings =
        tokio::time::interval_at(tokio::time::Instant::now() + ping_interval, ping_interval);
    let mut answered = true;
    let code = loop {
        tokio::select! {
            out = outbox.next(capture) => match out {
                Out::Text(text) => send_frame(&mut sink, Frame::Text(text)).await?,
                Out::Frame(bytes) => send_frame(&mut sink, Frame::Binary(bytes)).await?,
                Out::End(text, code) => {
                    send_frame(&mut sink, Frame::Text(text)).await?;
                    break Some(code);
                }
            },
            frame = frames.next() => match frame {
                Some(Ok(Frame::Text(text))) => message(capture, stream, &text),
                Some(Ok(Frame::Pong(_))) => answered = true,
                Some(Ok(Frame::Binary(_) | Frame::Ping(_) | Frame::Frame(_))) => {}
                Some(Ok(Frame::Close(_)) | Err(_)) | None => break None,
            },
            _ = pings.tick() => {
                if !answered {
                    break None;
                }
                answered = false;
                send_frame(&mut sink, Frame::Ping(Vec::new().into())).await?;
            }
        }
    };
    if let Some(code) = code {
        let frame = CloseFrame {
            code: CloseCode::from(code),
            reason: "".into(),
        };
        send_frame(&mut sink, Frame::Close(Some(frame))).await?;
    }
    let _ = tokio::time::timeout(WRITE_TIMEOUT, sink.close()).await;
    code
}

fn message(capture: &Capture, stream: u64, text: &str) {
    match serde_json::from_str::<ClientMessage>(text) {
        Ok(ClientMessage::Resize {
            width,
            height,
            scale,
        }) => capture.resize(stream, bounded(ScreenSize { width, height }, scale)),
        Ok(ClientMessage::Keyframe {}) => capture.request_frames(stream),
        Ok(ClientMessage::Focus { focused }) => capture.focus(stream, focused),
        Ok(ClientMessage::Applications(_)) => capture.applications(stream, None),
        Ok(ClientMessage::OpenApplication(app)) => capture.applications(stream, Some(app.id)),
        Ok(
            command @ (ClientMessage::Bring { .. }
            | ClientMessage::ReturnWindow { .. }
            | ClientMessage::Tile {}
            | ClientMessage::Cascade {}
            | ClientMessage::Restore {}),
        ) => capture.desktop(stream, command),
        Ok(input) => {
            if let Some(line) = super::input::line(&input) {
                capture.input(stream, line);
            }
        }
        Err(_) => {}
    }
}

/// `size` and `scale` within what a capture takes; a scale that isn't a number is none.
pub(crate) fn bounded(size: ScreenSize, scale: Option<f64>) -> Fit {
    Fit {
        size: ScreenSize {
            width: size.width.clamp(MIN_SIDE, MAX_SIDE),
            height: size.height.clamp(MIN_SIDE, MAX_SIDE),
        },
        scale: scale
            .filter(|scale| scale.is_finite() && *scale > 0.0)
            .map(|scale| scale.clamp(MIN_SCALE, MAX_SCALE)),
    }
}
