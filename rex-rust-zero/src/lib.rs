//! A revision-64 Rex shell client. Each attachment owns both sockets and
//! consumes its own command receiver. Reconnect with a new attachment.
mod model;
pub mod stream;
pub mod transport;

use futures_util::SinkExt;
use futures_util::StreamExt;
pub use model::*;
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::Value;
use serde_json::json;
use std::time::Duration;
use stream::Decoder;
use tokio::io::AsyncRead;
use tokio::io::AsyncWrite;
use tokio::sync::mpsc;
use tokio::time::Instant;
use tokio::time::sleep_until;
use tokio::time::timeout;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Message;
use transport::Channel;
use transport::Route;

const LIMIT: Duration = Duration::from_secs(15);
const REVISION: u32 = 64;
const MAX_INPUT: usize = 128 * 1024;

pub type Result<T> = std::result::Result<T, Error>;

// Never forward server messages, data tickets, terminal bytes or upgrade headers.
#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("expected a running local Rex Unix socket")]
    Discovery,
    #[error("Rex disconnected")]
    Transport,
    #[error("Rex timed out")]
    Timeout,
    #[error("Rex protocol error: {0}")]
    Protocol(&'static str),
    #[error("Rex rejected {0}")]
    Rejected(&'static str),
    #[error("selection is unavailable")]
    Unavailable,
    #[error("input buffer full")]
    Full,
    #[error("input delivery uncertain. Inspect the shell before retyping")]
    Uncertain,
    #[error("renderer stopped")]
    Stopped,
}

impl From<tokio_tungstenite::tungstenite::Error> for Error {
    fn from(_: tokio_tungstenite::tungstenite::Error) -> Self {
        Self::Transport
    }
}

async fn bounded<T>(work: impl Future<Output = T>) -> Result<T> {
    timeout(LIMIT, work).await.map_err(|_| Error::Timeout)
}

fn decode<T: DeserializeOwned>(value: Value) -> Result<T> {
    serde_json::from_value(value).map_err(|_| Error::Protocol("response schema"))
}

async fn message<S: AsyncRead + AsyncWrite + Unpin>(
    ws: &mut WebSocketStream<S>,
) -> Result<Message> {
    loop {
        match ws.next().await.ok_or(Error::Transport)?? {
            Message::Ping(_) | Message::Pong(_) => continue,
            Message::Close(_) => return Err(Error::Transport),
            msg => return Ok(msg),
        }
    }
}

async fn binary<S: AsyncRead + AsyncWrite + Unpin>(
    ws: &mut WebSocketStream<S>,
) -> Result<tokio_tungstenite::tungstenite::Bytes> {
    match message(ws).await? {
        Message::Binary(b) => Ok(b),
        _ => Err(Error::Protocol("binary data expected")),
    }
}

struct Control<S> {
    ws: WebSocketStream<S>,
    seq: u64,
}

impl<S: AsyncRead + AsyncWrite + Unpin> Control<S> {
    async fn read(&mut self) -> Result<Value> {
        let Message::Text(text) = message(&mut self.ws).await? else {
            return Err(Error::Protocol("control text expected"));
        };
        serde_json::from_str(text.as_str()).map_err(|_| Error::Protocol("control JSON"))
    }

    async fn start(&mut self, method: &'static str, payload: Value) -> Result<()> {
        self.seq += 1;
        let request =
            json!({"type":"request","id":self.seq.to_string(),"method":method,"payload":payload});
        self.ws.send(Message::text(request.to_string())).await?;
        Ok(())
    }

    fn response(&self, mut msg: Value, method: &'static str) -> Result<Value> {
        if msg["type"] != "response" || msg["id"] != self.seq.to_string() {
            return Err(Error::Protocol("unexpected response"));
        }
        if !msg["error"].is_null() {
            return Err(Error::Rejected(method));
        }
        Ok(msg["payload"].take())
    }

    async fn call<T: DeserializeOwned>(
        &mut self,
        method: &'static str,
        payload: Value,
    ) -> Result<T> {
        bounded(async {
            self.start(method, payload).await?;
            loop {
                let msg = self.read().await?;
                if msg["type"] != "event" {
                    return decode(self.response(msg, method)?);
                }
            }
        })
        .await?
    }
}

#[derive(Deserialize)]
struct Bootstrap {
    client_id: String,
    attach_all: Directory,
    #[serde(default, deserialize_with = "list")]
    attached_sessions: Vec<Attached>,
}
#[derive(Deserialize)]
struct Attached {
    session: Session,
}
#[derive(Deserialize)]
struct Hosts {
    #[serde(default, deserialize_with = "list")]
    hosts: Vec<Host>,
}
#[derive(Deserialize)]
struct Ticket {
    ticket: String,
}

async fn bootstrap<R: Route>(
    route: &R,
    session: Option<&str>,
) -> Result<(Control<R::Io>, Bootstrap)> {
    let mut control = Control {
        ws: bounded(route.open(Channel::Control)).await??,
        seq: 0,
    };
    let greeting = json!({"type":"hello","api_revision":REVISION,"api_min_revision":REVISION,
        "client":{"kind":"app","name":"Weave Rust Zero","platform":route.platform()}});
    bounded(control.ws.send(Message::text(greeting.to_string()))).await??;
    let welcome = bounded(control.read()).await??;
    if welcome["type"] != "welcome" || welcome["api_revision"] != REVISION {
        return Err(Error::Protocol("expected API 64"));
    }
    let result = control
        .call(
            "session.bootstrap",
            json!({"event_scope":"session",
        "attach_session_ids":session.into_iter().collect::<Vec<_>>()}),
        )
        .await?;
    Ok((control, result))
}

pub async fn discover(route: &impl Route) -> Result<Directory> {
    Ok(bootstrap(route, None).await?.1.attach_all)
}

pub struct Selection<'a, R: Route> {
    route: &'a R,
    control: Control<R::Io>,
    client: String,
    pub directory: Directory,
    pub hosts: Vec<Host>,
    pub view: View,
    session: String,
}

pub async fn inspect<'a, R: Route>(route: &'a R, session: &str) -> Result<Selection<'a, R>> {
    let (mut control, boot) = bootstrap(route, Some(session)).await?;
    if !boot
        .attached_sessions
        .iter()
        .any(|a| a.session.session_id == session)
    {
        return Err(Error::Unavailable);
    }
    let hosts: Hosts = control.call("hosts.list", json!({})).await?;
    let view: View = control
        .call("session.view", json!({"session_id":session}))
        .await?;
    if view.session_id != session {
        return Err(Error::Unavailable);
    }
    Ok(Selection {
        route,
        control,
        client: boot.client_id,
        directory: boot.attach_all,
        hosts: hosts.hosts,
        view,
        session: session.into(),
    })
}

pub struct Terminal<S> {
    control: Control<S>,
    data: WebSocketStream<S>,
    decoder: Decoder,
    client: String,
    session: String,
    block: String,
}

impl<R: Route> Selection<'_, R> {
    /// The data ticket is only ever presented through the original route.
    pub async fn attach(mut self, block: &str) -> Result<Terminal<R::Io>> {
        if self.view.select(Some(block)).is_none() {
            return Err(Error::Unavailable);
        }
        let ticket: Ticket = self
            .control
            .call(
                "data.connect",
                json!({"session_id":self.session,
            "block_id":block,"data_ref_id":"terminal","subprotocol":Channel::Data.protocol()}),
            )
            .await?;
        let mut data = bounded(self.route.open(Channel::Data)).await??;
        bounded(data.send(Message::binary(stream::hello(&ticket.ticket)?))).await??;
        let welcome = bounded(binary(&mut data)).await??;
        let decoder = Decoder::welcome(welcome.as_ref())?;
        Ok(Terminal {
            control: self.control,
            data,
            decoder,
            client: self.client,
            session: self.session,
            block: block.into(),
        })
    }
}

#[derive(Clone, Copy)]
enum Action {
    Resize,
    Take,
    Input(usize),
}
impl Action {
    fn method(self) -> &'static str {
        match self {
            Self::Resize => "com.superlogical.terminal.resize",
            Self::Take => "session.own_block",
            Self::Input(_) => "com.superlogical.terminal.input",
        }
    }
}

#[derive(Default)]
struct Queue {
    size: Option<Size>,
    keys: String,
    claimed: bool,
    pending: Option<Action>,
}

impl Queue {
    fn enqueue(&mut self, cmd: Command) -> Result<()> {
        match cmd {
            Command::Fit { size } if size.cols > 0 && size.rows > 0 => self.size = Some(size),
            Command::Fit { .. } => return Err(Error::Protocol("zero size")),
            Command::Input { text } => {
                if text.len() > MAX_INPUT - self.keys.len() {
                    return Err(Error::Full);
                }
                self.keys.push_str(&text);
            }
        }
        Ok(())
    }

    fn next(&mut self, session: &str, block: &str) -> Option<(Action, Value)> {
        if self.pending.is_some() {
            return None;
        }
        let (action, payload) = if let Some(size) = self.size.take() {
            (
                Action::Resize,
                json!({"session_id":session,"block_id":block,"args":{"columns":size.cols,"rows":size.rows}}),
            )
        } else if self.keys.is_empty() {
            return None;
        } else if !self.claimed {
            (
                Action::Take,
                json!({"session_id":session,"block_ids":[block],"mode":"take"}),
            )
        } else {
            let n = self.keys.find('\r').map_or(self.keys.len(), |i| i + 1);
            let text = &self.keys[..n];
            (
                Action::Input(n),
                json!({"session_id":session,"block_id":block,"args":{"parts":[{"text":text}]}}),
            )
        };
        self.pending = Some(action);
        Some((action, payload))
    }

    fn acknowledge(&mut self, payload: Value, client: &str, block: &str) -> Result<()> {
        match self.pending.ok_or(Error::Protocol("no request"))? {
            Action::Resize => {}
            Action::Take => {
                let owned = payload["blocks"].as_array().is_some_and(|bs| {
                    bs.iter()
                        .any(|b| b["block_id"] == block && b["owner"] == client)
                });
                if !owned {
                    return Err(Error::Rejected("ownership"));
                }
                self.claimed = true;
            }
            Action::Input(n) => {
                if payload["bytes_written"].as_u64() != Some(n as u64) {
                    return Err(Error::Uncertain);
                }
                self.keys.drain(..n);
                // A different viewer can take ownership without changing size.
                if self.keys.is_empty() {
                    self.claimed = false;
                }
            }
        }
        self.pending = None;
        Ok(())
    }
}

impl<S: AsyncRead + AsyncWrite + Unpin> Terminal<S> {
    pub fn client_id(&self) -> &str {
        &self.client
    }

    /// Feed a fresh channel per attachment. Dropping the future drops both
    /// sockets and all queued input. Cancellation is always uncertain.
    pub async fn run(
        mut self,
        mut commands: mpsc::Receiver<Command>,
        events: mpsc::Sender<Event>,
    ) -> Result<()> {
        let mut queue = Queue::default();
        let result = self.drive(&mut queue, &mut commands, events).await;
        if matches!(queue.pending, Some(Action::Input(_))) {
            return Err(Error::Uncertain);
        }
        result
    }

    async fn drive(
        &mut self,
        queue: &mut Queue,
        commands: &mut mpsc::Receiver<Command>,
        events: mpsc::Sender<Event>,
    ) -> Result<()> {
        let mut deadline = Instant::now() + LIMIT;
        loop {
            if self.decoder.live()
                && let Some((action, params)) = queue.next(&self.session, &self.block)
            {
                deadline = Instant::now() + LIMIT;
                bounded(self.control.start(action.method(), params)).await??;
            }
            tokio::select! {
                _ = events.closed() => return Err(Error::Stopped),
                _ = sleep_until(deadline), if !self.decoder.live() || queue.pending.is_some() => {
                    return Err(Error::Timeout);
                }
                command = commands.recv(), if self.decoder.live() => {
                    let Some(command) = command else { return Ok(()) };
                    queue.enqueue(command)?;
                }
                msg = self.control.read() => {
                    let msg = msg?;
                    if msg["type"] == "event" { continue; }
                    let action = queue.pending.ok_or(Error::Protocol("unsolicited response"))?;
                    let payload = self.control.response(msg, action.method())?;
                    queue.acknowledge(payload, &self.client, &self.block)?;
                }
                bytes = binary(&mut self.data) => {
                    for event in self.decoder.feed(bytes?.as_ref())? {
                        if let Event::Resize { ref owner, .. } = event
                            && owner.as_ref() != Some(&self.client) {
                            queue.claimed = false;
                        }
                        let exit = matches!(event, Event::Exit(_));
                        bounded(events.send(event)).await?.map_err(|_| Error::Stopped)?;
                        if exit { return Ok(()); }
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;

    #[test]
    fn ticket_size_and_encoding() {
        let ticket = URL_SAFE_NO_PAD.encode([255; 16]);
        let message = stream::hello(&ticket).unwrap();
        assert_eq!(message[0], 1);
        assert_eq!(message[1..], [255; 16]);
        assert!(stream::hello("bad").is_err());
    }

    #[test]
    fn resize_coalesces_and_input_waits_for_ownership_and_ack() {
        let mut q = Queue::default();
        for cols in [80, 100] {
            q.enqueue(Command::Fit {
                size: Size { cols, rows: 30 },
            })
            .unwrap();
        }
        let (resize, args) = q.next("s", "b").unwrap();
        assert!(matches!(resize, Action::Resize));
        assert_eq!(args["args"]["columns"], 100);
        q.enqueue(Command::Input {
            text: "read λ\r".into(),
        })
        .unwrap();
        assert!(q.next("s", "b").is_none());
        q.acknowledge(Value::Null, "c", "b").unwrap();
        assert!(matches!(q.next("s", "b"), Some((Action::Take, _))));
        q.enqueue(Command::Input {
            text: "answer\r".into(),
        })
        .unwrap();
        assert!(q.next("s", "b").is_none());
        q.acknowledge(json!({"blocks":[{"block_id":"b","owner":"c"}]}), "c", "b")
            .unwrap();
        let (first, params) = q.next("s", "b").unwrap();
        assert!(matches!(first, Action::Input(8)));
        insta::assert_snapshot!(params.to_string(), @r#"{"args":{"parts":[{"text":"read λ\r"}]},"block_id":"b","session_id":"s"}"#);
        assert!(q.next("s", "b").is_none());
        q.acknowledge(json!({"bytes_written":8}), "c", "b").unwrap();
        assert_eq!(
            q.next("s", "b").unwrap().1["args"]["parts"][0]["text"],
            "answer\r"
        );
        assert!(matches!(
            q.acknowledge(json!({"bytes_written":6}), "c", "b"),
            Err(Error::Uncertain)
        ));
        assert!(q.next("s", "b").is_none());
    }

    #[test]
    fn bounded_input_and_failed_claim() {
        let mut q = Queue::default();
        assert!(matches!(
            q.enqueue(Command::Input {
                text: "a".repeat(MAX_INPUT + 1)
            }),
            Err(Error::Full)
        ));
        assert!(q.next("s", "b").is_none());
        q.enqueue(Command::Input { text: "x".into() }).unwrap();
        assert!(q.next("s", "b").is_some());
        assert!(
            q.acknowledge(
                json!({"blocks":[{"block_id":"other","owner":"c"}]}),
                "c",
                "b"
            )
            .is_err()
        );
        assert!(q.next("s", "b").is_none());
    }
}
