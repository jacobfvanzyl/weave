//! Terminals' and screens' streams, for the page (ADR 0032, WVE-205, WVE-236). Their bytes never
//! cross Tauri's IPC: the page opens a WebSocket for each terminal it draws, or window it shows,
//! here, on a loopback port the core listens on, and the core passes it through to the stream
//! the Host serves: this Mac's Host's on `terminals.sock`, as local clients reach it, which
//! serves both kinds by subprotocol, or any other Host's through the Dispatcher, which the core
//! opens and proves the device on, as it does every connection ([`crate::core`]). The page speaks
//! the stream's protocol on it itself (`Open` with the ticket `terminals/attach` or
//! `screens/attach` gave it, then frames). Only local screen streams authorize a native layer:
//! the core gives the page a stream-specific handle in the Host's `surfaces` offer. It never
//! inspects encoded frames or input.
//!
//! Loopback isn't the app's alone, as a Unix socket's mode makes one: any program on this Mac,
//! and any page in a browser, can connect to the port. So the page asks the core for each stream
//! ([`Streams::offer`]) and gets an address with a key in it, random, good once and for half a
//! minute; the core takes a connection only at such an address, and from a page only when it's
//! the app's own (`Origin`). When the app's page loads again, the streams it had and the keys it
//! hadn't used go.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::PoisonError;
use std::time::Duration;
use std::time::Instant;

use futures::SinkExt as _;
use futures::StreamExt as _;
use tokio::io::AsyncRead;
use tokio::io::AsyncWrite;
use tokio::net::TcpListener;
use tokio::net::TcpStream;
use tokio::net::UnixStream;
use tokio::sync::mpsc::UnboundedSender;
use tokio::sync::mpsc::unbounded_channel;
use tokio::task::AbortHandle;
use tokio::time::timeout;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest as _;
use tokio_tungstenite::tungstenite::handshake::server::ErrorResponse;
use tokio_tungstenite::tungstenite::handshake::server::Request;
use tokio_tungstenite::tungstenite::handshake::server::Response;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::http::StatusCode;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use weave_host_client::carry;
use weave_host_protocol::dispatcher::CarriedStream;
use weave_host_protocol::screens::stream::SUBPROTOCOL as SCREEN_SUBPROTOCOL;
use weave_host_protocol::terminals::stream::SUBPROTOCOL as TERMINAL_SUBPROTOCOL;

use crate::core::Core;
use crate::core::Failure;
use crate::pairing::Profile;

/// How long the page has to open a stream it asked for.
const KEY_LIFETIME: Duration = Duration::from_secs(30);

/// Bound each write as the Host does. A suspended page may leave its socket open
/// without reading, keeping a screen and any windows moved onto it alive.
const WRITE_TIMEOUT: Duration = Duration::from_secs(5);

/// How long the core waits for its own port to answer before it takes it for gone.
const PROBE: Duration = Duration::from_millis(250);

/// The built app's page.
const APP_ORIGIN: &str = "tauri://localhost";

/// Where a stream goes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Target {
    /// This Mac's Host, on its terminal socket.
    Local,
    /// Another Host, by id, through the Dispatcher.
    Host(Profile, String),
}

/// What a stream carries.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    /// A terminal's (`weave-terminal`).
    Terminal,
    /// A window's (`weave-screen`, WVE-236).
    Screen,
}

impl Kind {
    /// The subprotocol the page asks for, and the Host's stream answers to.
    fn subprotocol(self) -> &'static str {
        match self {
            Self::Terminal => TERMINAL_SUBPROTOCOL,
            Self::Screen => SCREEN_SUBPROTOCOL,
        }
    }

    /// What the Dispatcher is asked to carry for it.
    fn carried(self) -> CarriedStream {
        match self {
            Self::Terminal => CarriedStream::Terminal,
            Self::Screen => CarriedStream::Screen,
        }
    }
}

struct Offered {
    target: Target,
    kind: Kind,
    until: Instant,
}

/// The streams the page may open, and those it has.
pub struct Streams {
    /// Where the core listens, once it does.
    address: Mutex<Option<SocketAddr>>,
    /// Whether Vite's pages on this computer are the app's too, as under `tauri dev`.
    dev: bool,
    offered: Mutex<HashMap<String, Offered>>,
    open: Mutex<Vec<AbortHandle>>,
    /// Takes a new listener to the task that accepts, in place of the one it has.
    rebound: Mutex<Option<UnboundedSender<std::net::TcpListener>>>,
    /// Only the Mac has a Host of its own, with native surfaces it can subscribe to.
    #[cfg(target_os = "macos")]
    pub(crate) layers: Arc<crate::layers::Layers>,
}

fn locked<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Independent, opaque keys for loopback addresses and local layer handles.
pub(crate) fn random_key() -> Result<String, getrandom::Error> {
    let mut bytes = [0_u8; 32];
    getrandom::fill(&mut bytes)?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

impl Streams {
    pub fn new(dev: bool) -> Self {
        Self {
            address: Mutex::new(None),
            dev,
            offered: Mutex::new(HashMap::new()),
            open: Mutex::new(Vec::new()),
            rebound: Mutex::new(None),
            #[cfg(target_os = "macos")]
            layers: Arc::default(),
        }
    }

    /// Where the core listens, on a port that still answers. iOS takes a suspended app's
    /// listening socket away, and nothing says so when the app comes back: the port just
    /// refuses. So each offer tries it first, and listens on a new one if it's gone.
    fn listening(&self) -> Result<SocketAddr, Failure> {
        let unheard = || Failure::new("connection", "The app isn't listening for its streams.");
        let mut address = locked(&self.address);
        let current = (*address).ok_or_else(unheard)?;
        if std::net::TcpStream::connect_timeout(&current, PROBE).is_ok() {
            return Ok(current);
        }
        let listener = bind().map_err(|error| {
            Failure::new(
                "connection",
                format!("The app couldn't listen for its streams again: {error}"),
            )
        })?;
        let again = listener.local_addr().map_err(|_| unheard())?;
        locked(&self.rebound)
            .as_ref()
            .ok_or_else(unheard)?
            .send(listener)
            .map_err(|_| unheard())?;
        tracing::info!(%again, "listening for terminal and screen streams again");
        *address = Some(again);
        Ok(again)
    }

    /// An address the page opens one WebSocket at, soon, for a stream of `kind` to `target`.
    pub fn offer(&self, target: Target, kind: Kind) -> Result<String, Failure> {
        let address = self.listening()?;
        let key = random_key()
            .map_err(|error| Failure::new("connection", format!("no random key: {error}")))?;
        let now = Instant::now();
        let mut offered = locked(&self.offered);
        offered.retain(|_, offer| offer.until > now);
        offered.insert(
            key.clone(),
            Offered {
                target,
                kind,
                until: now + KEY_LIFETIME,
            },
        );
        Ok(format!("ws://{address}/{key}"))
    }

    /// Ends every stream and forgets every key, as when the page loads again.
    pub fn close_all(&self) {
        locked(&self.offered).clear();
        for stream in locked(&self.open).drain(..) {
            stream.abort();
        }
        #[cfg(target_os = "macos")]
        self.layers.close_all();
    }

    /// How many streams are open.
    pub fn len(&self) -> usize {
        let mut open = locked(&self.open);
        open.retain(|stream| !stream.is_finished());
        open.len()
    }

    /// Whether none is.
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// The target and kind a key was offered for, once.
    fn take(&self, key: &str) -> Option<(Target, Kind)> {
        let offer = locked(&self.offered).remove(key)?;
        (offer.until > Instant::now()).then_some((offer.target, offer.kind))
    }

    /// Whether a page at `origin` is the app's. A connection that names none isn't a page's.
    fn own_page(&self, origin: Option<&str>) -> bool {
        match origin {
            None => true,
            Some(APP_ORIGIN) => true,
            Some(origin) => {
                self.dev
                    && ["http://localhost", "http://127.0.0.1"].iter().any(|own| {
                        origin == *own
                            || origin
                                .strip_prefix(own)
                                .is_some_and(|rest| rest.starts_with(':'))
                    })
            }
        }
    }
}

/// Starts listening for the page's streams on a loopback port of its own. Call it once, inside
/// the runtime.
pub fn listen(core: &Arc<Core>) -> std::io::Result<SocketAddr> {
    let listener = bind()?;
    let address = listener.local_addr()?;
    let mut listener = TcpListener::from_std(listener)?;
    let (rebound, mut rebinding) = unbounded_channel();
    *locked(&core.streams().address) = Some(address);
    *locked(&core.streams().rebound) = Some(rebound);
    let core = Arc::clone(core);
    tokio::spawn(async move {
        loop {
            let accepted = tokio::select! {
                accepted = listener.accept() => accepted,
                Some(again) = rebinding.recv() => {
                    match TcpListener::from_std(again) {
                        Ok(again) => listener = again,
                        Err(error) => tracing::warn!(%error, "couldn't listen for terminal and screen streams again"),
                    }
                    continue;
                }
            };
            let Ok((stream, _)) = accepted else {
                tokio::time::sleep(Duration::from_millis(100)).await;
                continue;
            };
            let _ = stream.set_nodelay(true);
            let serving = Arc::clone(&core);
            // A reload must see the task as soon as it can consume a one-use offer.
            let mut open = locked(&core.streams().open);
            open.retain(|stream| !stream.is_finished());
            let task = tokio::spawn(async move { serve(&serving, stream).await });
            open.push(task.abort_handle());
        }
    });
    Ok(address)
}

/// A listener on a loopback port of its own.
fn bind() -> std::io::Result<std::net::TcpListener> {
    let listener = std::net::TcpListener::bind("127.0.0.1:0")?;
    listener.set_nonblocking(true)?;
    Ok(listener)
}

fn refuse(status: StatusCode, why: &str) -> ErrorResponse {
    let mut response = ErrorResponse::new(Some(why.to_owned()));
    *response.status_mut() = status;
    response
}

/// One connection from the page: takes it if it's at an address offered, then passes it through
/// to the stream there.
// The handshake's callback answers with tungstenite's own response.
#[allow(clippy::result_large_err)]
async fn serve(core: &Arc<Core>, stream: TcpStream) {
    let streams = core.streams();
    let mut target = None;
    let handshake =
        tokio_tungstenite::accept_hdr_async(stream, |request: &Request, mut response: Response| {
            let header = |name: &str| {
                request
                    .headers()
                    .get(name)
                    .and_then(|value| value.to_str().ok())
            };
            if !streams.own_page(header("Origin")) {
                return Err(refuse(StatusCode::FORBIDDEN, "not the app's page"));
            }
            let asks = |subprotocol: &str| {
                header("Sec-WebSocket-Protocol").is_some_and(|protocols| {
                    protocols.split(',').any(|one| one.trim() == subprotocol)
                })
            };
            if !asks(TERMINAL_SUBPROTOCOL) && !asks(SCREEN_SUBPROTOCOL) {
                return Err(refuse(
                    StatusCode::BAD_REQUEST,
                    "not a stream the app passes on",
                ));
            }
            let key = request.uri().path().trim_start_matches('/');
            let Some((offered, kind)) = streams.take(key) else {
                return Err(refuse(StatusCode::FORBIDDEN, "no stream was offered here"));
            };
            // The address was offered for one kind: a terminal's isn't opened as a window's.
            if !asks(kind.subprotocol()) {
                return Err(refuse(
                    StatusCode::BAD_REQUEST,
                    "another kind of stream was offered here",
                ));
            }
            target = Some((offered, kind));
            response.headers_mut().insert(
                "Sec-WebSocket-Protocol",
                HeaderValue::from_static(kind.subprotocol()),
            );
            Ok(response)
        });
    let Ok(Ok(mut page)) = timeout(KEY_LIFETIME, handshake).await else {
        return;
    };
    let Some((target, kind)) = target else {
        return;
    };
    let upstream = timeout(KEY_LIFETIME, core.stream(&target, kind))
        .await
        .unwrap_or_else(|_| {
            Err(Failure::new(
                "connection",
                "The Host didn't open the stream in time.",
            ))
        });
    match upstream {
        Ok(Upstream::Local(host)) => {
            // Keep an offer only while this stream is alive, including on cancellation. A
            // carried stream or the web view itself must never name a local Mach service.
            #[cfg(target_os = "macos")]
            let mut offer = (kind == Kind::Screen).then(|| streams.layers.offer());
            splice(page, *host, WRITE_TIMEOUT, |_text| {
                #[cfg(target_os = "macos")]
                {
                    offer.as_mut().and_then(|offer| offer.rewrite(_text))
                }
                #[cfg(not(target_os = "macos"))]
                {
                    None
                }
            })
            .await;
        }
        Ok(Upstream::Carried(host)) => splice(page, *host, WRITE_TIMEOUT, |_| None).await,
        Err(failure) => {
            // A close frame's reason is at most 123 bytes.
            let mut reason = failure.message;
            let mut end = reason.len().min(120);
            while !reason.is_char_boundary(end) {
                end -= 1;
            }
            reason.truncate(end);
            let frame = CloseFrame {
                code: CloseCode::Error,
                reason: reason.into(),
            };
            let _ = timeout(WRITE_TIMEOUT, page.close(Some(frame))).await;
        }
    }
}

/// A terminal's or window's stream as the Host serves it.
pub enum Upstream {
    Local(Box<WebSocketStream<UnixStream>>),
    Carried(Box<carry::Socket>),
}

impl Core {
    /// Opens the stream of `kind` at `target`: the page's `Open` is its first frame.
    async fn stream(&self, target: &Target, kind: Kind) -> Result<Upstream, Failure> {
        match target {
            Target::Local => {
                let socket = self.terminal_socket().ok_or_else(|| {
                    Failure::new("connection", "This Mac has no home directory for its Host.")
                })?;
                local(socket, kind).await.map(Box::new).map(Upstream::Local)
            }
            Target::Host(profile, host) => {
                let via = self.for_profile(*profile).via()?;
                let (carried, _) = carry::open(&via, self.client(), host, kind.carried()).await?;
                match carried {
                    carry::Carried::WebSocket(socket) => Ok(Upstream::Carried(socket)),
                    carry::Carried::Socket(..) => Err(Failure::new(
                        "connection",
                        "The Dispatcher carried the stream over its socket, which the app doesn't use.",
                    )),
                }
            }
        }
    }
}

/// This Mac's Host's stream socket, as a WebSocket for a stream of `kind`: only this user's
/// programs reach it.
async fn local(socket: PathBuf, kind: Kind) -> Result<WebSocketStream<UnixStream>, Failure> {
    let what = match kind {
        Kind::Terminal => "terminals",
        Kind::Screen => "screens",
    };
    let unreachable = |error: &dyn std::fmt::Display| {
        Failure::new(
            "connection",
            format!(
                "Couldn't reach this Mac's Host's {what} at {}: {error}. Update the Host if \
                 it's older than this app.",
                socket.display()
            ),
        )
    };
    let stream = UnixStream::connect(&socket)
        .await
        .map_err(|error| unreachable(&error))?;
    let mut request = "ws://localhost/"
        .into_client_request()
        .map_err(|error| unreachable(&error))?;
    request.headers_mut().insert(
        "Sec-WebSocket-Protocol",
        HeaderValue::from_static(kind.subprotocol()),
    );
    let (socket, _) = tokio_tungstenite::client_async(request, stream)
        .await
        .map_err(|error| unreachable(&error))?;
    Ok(socket)
}

/// Passes every frame through, both ways, until either end closes; a close goes through
/// with its code and reason, as the Host's say why a stream ended. One frame at a time each way,
/// so an end that reads slowly slows the other, and the Host sees a page that fell behind.
async fn splice<P, H>(
    mut page: WebSocketStream<P>,
    mut host: WebSocketStream<H>,
    write_timeout: Duration,
    mut from_host: impl FnMut(&str) -> Option<String>,
) where
    P: AsyncRead + AsyncWrite + Unpin,
    H: AsyncRead + AsyncWrite + Unpin,
{
    loop {
        let sent = tokio::select! {
            message = page.next() => {
                forward(&mut page, &mut host, message.and_then(Result::ok), write_timeout).await
            },
            message = host.next() => {
                let mut message = message.and_then(Result::ok);
                if let Some(Message::Text(text)) = &mut message
                    && let Some(replacement) = from_host(text)
                {
                    *text = replacement.into();
                }
                forward(&mut host, &mut page, message, write_timeout).await
            },
        };
        if !sent {
            return;
        }
    }
}

/// The deadline begins only after a read. An idle terminal or a still picture
/// costs no timer. A timed-out write can be partial, so discard both sockets.
async fn forward<S, D>(
    source: &mut WebSocketStream<S>,
    destination: &mut WebSocketStream<D>,
    message: Option<Message>,
    limit: Duration,
) -> bool
where
    S: AsyncRead + AsyncWrite + Unpin,
    D: AsyncRead + AsyncWrite + Unpin,
{
    let write = async {
        match message {
            Some(data @ (Message::Text(_) | Message::Binary(_))) => {
                if destination.send(data).await.is_ok() {
                    return true;
                }
                let _ = source.close(None).await;
            }
            Some(Message::Close(frame)) => {
                // Tungstenite queued an echo on read. A stalled sender mustn't
                // prevent the other end from receiving the original close.
                let _ = tokio::join!(source.flush(), destination.close(frame));
            }
            Some(_) => {
                // Each side answers its own pings.
                if source.flush().await.is_ok() {
                    return true;
                }
                let _ = destination.close(None).await;
            }
            None => {
                let _ = destination.close(None).await;
            }
        }
        false
    };
    timeout(limit, write).await.unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use pretty_assertions::assert_eq;
    use tokio::io::AsyncReadExt as _;
    use tokio::io::DuplexStream;
    use tokio_tungstenite::tungstenite::protocol::Role;

    type Socket = WebSocketStream<DuplexStream>;

    async fn pair(capacity: usize) -> (Socket, Socket) {
        let (client, server) = tokio::io::duplex(capacity);
        tokio::join!(
            WebSocketStream::from_raw_socket(client, Role::Client, None),
            WebSocketStream::from_raw_socket(server, Role::Server, None),
        )
    }

    fn close_message() -> Message {
        Message::Close(Some(CloseFrame {
            code: CloseCode::from(4010),
            reason: "a ticket already used".into(),
        }))
    }

    #[tokio::test]
    async fn the_original_close_reaches_the_other_end_and_the_sender() {
        for from_page in [true, false] {
            let (mut page, here) = pair(256).await;
            let (there, mut host) = pair(256).await;
            let sender = if from_page { &mut page } else { &mut host };
            sender.send(close_message()).await.expect("send close");
            timeout(
                Duration::from_secs(2),
                splice(here, there, WRITE_TIMEOUT, |_| None),
            )
            .await
            .expect("relay closes promptly");
            for peer in [&mut page, &mut host] {
                let close = peer
                    .next()
                    .await
                    .expect("close frame")
                    .expect("valid close");
                assert_eq!(close, close_message());
            }
        }
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn only_the_hosts_local_surface_offer_is_rewritten() {
        let layers = crate::layers::Layers::default();
        let mut offer = layers.offer();
        let (mut page, here) = pair(256).await;
        let (there, mut host) = pair(256).await;
        let relay = splice(here, there, WRITE_TIMEOUT, |text| offer.rewrite(text));
        let exchange = async {
            // A synthetic service name. No lookup or real capture.
            let service = "com.veezee.weave.screen.surfaces.77.1.0123456789abcdef0123456789abcdef";
            let raw =
                Message::text(serde_json::json!({"surfaces":{"service":service}}).to_string());
            page.send(raw.clone()).await.expect("page message");
            assert_eq!(host.next().await.expect("to Host").expect("frame"), raw);
            host.send(raw).await.expect("Host offer");
            let Message::Text(reply) = page.next().await.expect("to page").expect("frame") else {
                panic!("expected a layer offer");
            };
            assert!(!reply.contains(service));
            let value: serde_json::Value = serde_json::from_str(&reply).expect("JSON");
            assert_eq!(
                value["surfaces"]["service"].as_str().map(str::len),
                Some(64)
            );
            let frame = Message::binary(vec![2, 1, 0, 4]);
            host.send(frame.clone()).await.expect("video frame");
            assert_eq!(page.next().await.expect("video").expect("frame"), frame);
            page.close(None).await.expect("close");
        };
        timeout(Duration::from_secs(2), async {
            tokio::join!(relay, exchange)
        })
        .await
        .expect("local stream");
    }

    #[tokio::test]
    async fn a_stalled_send_pong_or_close_releases_the_stream_in_either_direction() {
        for from_page in [true, false] {
            for message in [
                Message::binary(vec![0; 128]),
                Message::Ping(vec![1; 32].into()),
                close_message(),
            ] {
                // Each socket holds less than a frame. The sender can finish once
                // splice starts reading, but neither peer reads the relay's write.
                let (mut page, here) = pair(8).await;
                let (there, mut host) = pair(8).await;
                let (sender, receiver) = if from_page {
                    (&mut page, &mut host)
                } else {
                    (&mut host, &mut page)
                };
                let pong = matches!(message, Message::Ping(_));
                let relay = splice(here, there, Duration::from_millis(30), |_| None);
                timeout(Duration::from_secs(2), async {
                    let ((), sent) = tokio::join!(relay, sender.send(message));
                    sent.expect("the entire incoming frame was read");
                })
                .await
                .expect("the blocked write must not hold the relay open");
                // Confirm we actually filled the outbound pipe, including the
                // forwarded close when the sender also didn't read its echo.
                let blocked = if pong { sender } else { receiver };
                let mut bytes = [0; 8];
                blocked
                    .get_mut()
                    .read_exact(&mut bytes)
                    .await
                    .expect("a partial frame");
            }
        }
    }

    #[test]
    fn only_the_apps_own_pages_may_open_a_stream() {
        let built = Streams::new(false);
        assert!(built.own_page(Some("tauri://localhost")));
        assert!(built.own_page(None));
        assert!(!built.own_page(Some("http://localhost:5174")));
        assert!(!built.own_page(Some("https://example.com")));
        let dev = Streams::new(true);
        assert!(dev.own_page(Some("http://localhost:5174")));
        assert!(dev.own_page(Some("http://127.0.0.1:5174")));
        assert!(!dev.own_page(Some("http://localhost.example.com")));
        assert!(!dev.own_page(Some("https://example.com")));
    }

    #[test]
    fn a_key_is_good_once_and_goes_when_the_page_loads_again() {
        let streams = Streams::new(false);
        assert_eq!(
            streams
                .offer(Target::Local, Kind::Terminal)
                .map_err(|failure| failure.kind),
            Err("connection")
        );
        let listener = bind().expect("a loopback port");
        let address = listener.local_addr().expect("its address");
        *locked(&streams.address) = Some(address);
        let key = |url: String| {
            url.strip_prefix(&format!("ws://{address}/"))
                .map(str::to_owned)
                .unwrap_or_default()
        };
        let first = key(streams
            .offer(
                Target::Host(Profile::Primary, "h-1".to_owned()),
                Kind::Terminal,
            )
            .unwrap_or_default());
        assert_eq!(first.len(), 64);
        assert_eq!(
            streams.take(&first),
            Some((
                Target::Host(Profile::Primary, "h-1".to_owned()),
                Kind::Terminal
            ))
        );
        assert_eq!(streams.take(&first), None);
        assert_eq!(streams.take("nothing"), None);
        let screen = key(streams
            .offer(Target::Local, Kind::Screen)
            .unwrap_or_default());
        assert_eq!(streams.take(&screen), Some((Target::Local, Kind::Screen)));
        let second = key(streams
            .offer(Target::Local, Kind::Terminal)
            .unwrap_or_default());
        assert_ne!(second, first);
        streams.close_all();
        assert_eq!(streams.take(&second), None);
    }

    #[test]
    fn a_port_that_stopped_answering_is_replaced_by_one_that_does() {
        let streams = Streams::new(false);
        let gone = bind().expect("a loopback port");
        let address = gone.local_addr().expect("its address");
        drop(gone);
        *locked(&streams.address) = Some(address);
        let (rebound, mut rebinding) = unbounded_channel();
        *locked(&streams.rebound) = Some(rebound);
        let url = streams
            .offer(Target::Local, Kind::Terminal)
            .expect("an offer");
        let again = rebinding.try_recv().expect("a new listener");
        let now = again.local_addr().expect("its address");
        assert_ne!(now, address);
        assert!(url.starts_with(&format!("ws://{now}/")));
        // While it answers, it stays.
        let next = streams
            .offer(Target::Local, Kind::Screen)
            .expect("an offer");
        assert!(next.starts_with(&format!("ws://{now}/")));
        assert!(rebinding.try_recv().is_err());
    }
}
