use std::collections::HashMap;
use std::marker::PhantomData;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::MutexGuard;
use std::sync::atomic::AtomicU64;
use std::sync::atomic::Ordering;

use futures::FutureExt;
use futures::SinkExt;
use futures::StreamExt;
use serde::Serialize;
use serde_json::Value;
use serde_json::json;
use tokio::sync::mpsc;
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

use crate::Error;
use crate::JsonRpcNotification;
use crate::JsonRpcRequest;
use crate::Role;
use crate::Transport;

type Reply = Result<Value, Error>;
type Waiters = HashMap<u64, oneshot::Sender<Reply>>;

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

struct Shared {
    out: mpsc::Sender<String>,
    closed: CancellationToken,
    next: AtomicU64,
    waiting: Mutex<Waiters>,
    active: Mutex<HashMap<Value, CancellationToken>>,
}

impl Shared {
    // Enqueue synchronously so a watch response precedes the first change
    // even if the watcher releases its lock immediately afterwards.
    fn send(&self, message: Value) -> Result<(), Error> {
        if self.closed.is_cancelled() || self.out.try_send(message.to_string()).is_err() {
            // A stalled peer must reconnect to recover missed state.
            self.closed.cancel();
            return Err(Error::closed());
        }
        Ok(())
    }
    fn reply(&self, id: Value, result: Reply) -> Result<(), Error> {
        self.send(match result {
            Ok(value) => json!({"jsonrpc":"2.0","id":id,"result":value}),
            Err(error) => json!({"jsonrpc":"2.0","id":id,"error":error}),
        })
    }
}

#[derive(Clone)]
pub struct ConnectionTo<R: Role> {
    shared: Arc<Shared>,
    peer: PhantomData<R>,
}

impl<R: Role> ConnectionTo<R> {
    pub async fn incoming_closed(&self) {
        self.shared.closed.cancelled().await
    }
    pub async fn send_request<Q: JsonRpcRequest>(&self, request: Q) -> Result<Q::Response, Error> {
        self.request(request.method(), &request).await
    }
    pub async fn request<T: serde::de::DeserializeOwned>(
        &self,
        method: &str,
        params: &impl Serialize,
    ) -> Result<T, Error> {
        let id = self.shared.next.fetch_add(1, Ordering::Relaxed);
        let params = serde_json::to_value(params).map_err(|_| Error::invalid_params())?;
        let (send, recv) = oneshot::channel();
        lock(&self.shared.waiting).insert(id, send);
        let _pending = Pending(&self.shared, id);
        self.shared
            .send(json!({"jsonrpc":"2.0","method":method,"params":params,"id":id}))?;
        let response = tokio::select! {
            biased;
            result=recv=>result.map_err(|_|Error::closed())??,
            ()=self.incoming_closed()=>return Err(Error::closed()),
        };
        serde_json::from_value(response)
            .map_err(|_| Error::internal_error().data("Invalid response"))
    }
    pub fn send_notification<N: JsonRpcNotification>(&self, n: N) -> Result<(), Error> {
        let params = serde_json::to_value(&n).map_err(|_| Error::invalid_params())?;
        self.shared
            .send(json!({"jsonrpc":"2.0","method":n.method(),"params":params}))
    }
    pub fn spawn(
        &self,
        job: impl Future<Output = Result<(), Error>> + Send + 'static,
    ) -> Result<(), Error> {
        let closed = self.shared.closed.clone();
        tokio::spawn(async move {
            tokio::select! {
                ()=closed.cancelled()=>{},
                _=job=>{},
            }
        });
        Ok(())
    }
}

// A timeout or dropped request releases the receiver and withdraws pending work.
struct Pending<'a>(&'a Shared, u64);
impl Drop for Pending<'_> {
    fn drop(&mut self) {
        if lock(&self.0.waiting).remove(&self.1).is_some() {
            let _ = self
                .0
                .send(json!({"jsonrpc":"2.0","method":"$/cancelRequest","params":{"id":self.1}}));
        }
    }
}

pub struct Responder<T> {
    id: Option<Value>,
    shared: Arc<Shared>,
    cancel: CancellationToken,
    response: PhantomData<T>,
}

impl<T: Serialize> Responder<T> {
    pub fn cancellation(&self) -> CancellationToken {
        self.cancel.clone()
    }
    pub fn respond(self, value: T) -> Result<(), Error> {
        self.respond_with_result(Ok(value))
    }
    pub fn respond_with_error(self, error: Error) -> Result<(), Error> {
        self.respond_with_result(Err(error))
    }
    pub fn respond_with_result(mut self, result: Result<T, Error>) -> Result<(), Error> {
        let result = result
            .and_then(|value| serde_json::to_value(value).map_err(|_| Error::internal_error()));
        let id = self.id.take().ok_or_else(Error::internal_error)?;
        lock(&self.shared.active).remove(&id);
        self.shared.reply(id, result)
    }
}
impl<T> Drop for Responder<T> {
    fn drop(&mut self) {
        if let Some(id) = self.id.take() {
            lock(&self.shared.active).remove(&id);
            let error = if self.cancel.is_cancelled() {
                Error::request_cancelled()
            } else {
                Error::internal_error()
            };
            let _ = self.shared.reply(id, Err(error));
        }
    }
}

type Handler<P> = Box<dyn Fn(Value, Value, ConnectionTo<P>) -> Result<(), Error> + Send + Sync>;
type Guard = Box<dyn Fn(&str) -> Option<Error> + Send + Sync>;

pub struct Builder<R: Role> {
    requests: HashMap<&'static str, Handler<R::Counterpart>>,
    notifications: HashMap<&'static str, Handler<R::Counterpart>>,
    guard: Option<Guard>,
}

impl<R: Role> Builder<R> {
    pub fn new(_: R) -> Self {
        Self {
            requests: HashMap::new(),
            notifications: HashMap::new(),
            guard: None,
        }
    }
    pub fn guard(mut self, check: impl Fn(&str) -> Option<Error> + Send + Sync + 'static) -> Self {
        self.guard = Some(Box::new(check));
        self
    }
    pub fn on_receive_request<Q: JsonRpcRequest>(
        mut self,
        handler: impl Fn(Q, Responder<Q::Response>, ConnectionTo<R::Counterpart>) -> Result<(), Error>
        + Send
        + Sync
        + 'static,
    ) -> Self {
        let handle = move |id: Value, params: Value, cx: ConnectionTo<R::Counterpart>| {
            let shared = cx.shared.clone();
            let cancel = shared.closed.child_token();
            {
                let mut active = lock(&shared.active);
                if active.contains_key(&id) {
                    return Err(Error::invalid_request());
                }
                active.insert(id.clone(), cancel.clone());
            }
            let responder = Responder {
                id: Some(id),
                shared,
                cancel,
                response: PhantomData,
            };
            match serde_json::from_value(params) {
                Ok(request) => handler(request, responder, cx),
                Err(_) => responder.respond_with_error(Error::invalid_params()),
            }
        };
        assert!(self.requests.insert(Q::METHOD, Box::new(handle)).is_none());
        self
    }
    pub fn on_receive_notification<N: JsonRpcNotification>(
        mut self,
        handler: impl Fn(N, ConnectionTo<R::Counterpart>) -> Result<(), Error> + Send + Sync + 'static,
    ) -> Self {
        let handle = move |_, params, cx| {
            let notification =
                serde_json::from_value(params).map_err(|_| Error::invalid_params())?;
            handler(notification, cx)
        };
        assert!(
            self.notifications
                .insert(N::METHOD, Box::new(handle))
                .is_none()
        );
        self
    }

    fn dispatch(&self, line: &str, cx: &ConnectionTo<R::Counterpart>) -> Result<(), Error> {
        let shared = &cx.shared;
        let mut msg: Value = match serde_json::from_str(line) {
            Ok(v) => v,
            Err(_) => return shared.reply(Value::Null, Err(Error::new(-32700, "Parse error"))),
        };
        if msg.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
            return shared.reply(Value::Null, Err(Error::invalid_request()));
        }
        let id = msg.get_mut("id").map(Value::take);
        if let Some(method) = msg.get_mut("method").map(Value::take) {
            let Some(method) = method.as_str() else {
                return shared.reply(Value::Null, Err(Error::invalid_request()));
            };
            let params = msg.get_mut("params").map_or_else(|| json!({}), Value::take);
            if let Some(id) = id {
                if !id.is_string() && !id.is_number() {
                    return shared.reply(Value::Null, Err(Error::invalid_request()));
                }
                if let Some(error) = self.guard.as_ref().and_then(|check| check(method)) {
                    return shared.reply(id, Err(error));
                }
                let Some(handle) = self.requests.get(method) else {
                    return shared.reply(id, Err(Error::method_not_found()));
                };
                return handle(id, params, cx.clone());
            }
            if method == "$/cancelRequest" {
                if let Some(token) = lock(&shared.active).get(&params["id"]) {
                    token.cancel();
                }
            } else if let Some(handle) = self.notifications.get(method) {
                handle(Value::Null, params, cx.clone())?;
            }
        } else if let Some(id) = id.and_then(|value| value.as_u64()) {
            if let Some(waiter) = lock(&shared.waiting).remove(&id) {
                let result = match (
                    msg.get_mut("result").map(Value::take),
                    msg.get_mut("error").map(Value::take),
                ) {
                    (Some(value), None) => Ok(value),
                    (None, Some(error)) => {
                        Err(serde_json::from_value(error).map_err(|_| Error::invalid_request())?)
                    }
                    _ => Err(Error::invalid_request()),
                };
                let _ = waiter.send(result);
            }
        } else {
            return Err(Error::invalid_request());
        }
        Ok(())
    }

    pub async fn connect_to(self, transport: Transport) -> Result<(), Error> {
        self.connect_with(transport, |cx| async move {
            cx.incoming_closed().await;
            Ok(())
        })
        .await
    }
    pub async fn connect_with<F: Future<Output = Result<(), Error>>>(
        self,
        mut transport: Transport,
        run: impl FnOnce(ConnectionTo<R::Counterpart>) -> F,
    ) -> Result<(), Error> {
        let (out, mut queue) = mpsc::channel(512);
        let closed = CancellationToken::new();
        let _on_drop = closed.clone().drop_guard();
        let shared = Arc::new(Shared {
            out,
            closed: closed.clone(),
            next: AtomicU64::new(1),
            waiting: Mutex::default(),
            active: Mutex::default(),
        });
        let cx = ConnectionTo {
            shared,
            peer: PhantomData,
        };
        let read = async {
            while let Some(line) = transport.reader.next().await {
                self.dispatch(&line.map_err(|_| Error::closed())?, &cx)?;
            }
            Ok(())
        };
        let write = async {
            while let Some(line) = queue.recv().await {
                transport
                    .writer
                    .send(line)
                    .await
                    .map_err(|_| Error::closed())?;
            }
            Ok(())
        };
        let run = run(cx.clone());
        tokio::pin!(run);
        let result = tokio::select! {
            result=&mut run=>return result,
            result=read=>result,
            result=write=>result,
            ()=closed.cancelled()=>Err(Error::closed()),
        };
        // Let a caller waiting for a reply observe the disconnect, including
        // when the peer sent a final reply and EOF in the same read.
        closed.cancel();
        let completed = run.now_or_never();
        result.and_then(|()| completed.unwrap_or_else(|| Err(Error::closed())))
    }
}
