//! Exercise the wire independently of the Host or a second copy of the codec.
#![allow(clippy::expect_used)]

use futures::SinkExt;
use futures::StreamExt;
use futures::channel::mpsc;
use serde::Deserialize;
use serde::Serialize;
use serde_json::Value;
use serde_json::json;
use weave_rpc::Builder;
use weave_rpc::Error;
use weave_rpc::Role;
use weave_rpc::Transport;

#[derive(Clone, Copy)]
struct Peer;
impl Role for Peer {
    type Counterpart = Self;
}

#[derive(Serialize, Deserialize)]
struct Echo {
    value: u32,
}
weave_rpc::request!(Echo, "echo", u32);

#[derive(Serialize, Deserialize)]
struct Changed {
    value: u32,
}
weave_rpc::notification!(Changed, "changed");

struct Wire {
    send: mpsc::UnboundedSender<std::io::Result<String>>,
    recv: mpsc::UnboundedReceiver<String>,
}
impl Wire {
    fn connect() -> (Self, Transport) {
        let (send, read) = mpsc::unbounded();
        let (write, recv) = mpsc::unbounded();
        (
            Self { send, recv },
            Transport::messages(write.sink_map_err(std::io::Error::other), read),
        )
    }
    fn send(&self, message: Value) {
        self.send
            .unbounded_send(Ok(message.to_string()))
            .expect("connected");
    }
    async fn next(&mut self) -> Value {
        let text = self.recv.next().await.expect("frame");
        serde_json::from_str(&text).expect("json")
    }
}

#[tokio::test]
async fn rejects_bad_input_before_dispatch_and_preserves_wire_order() {
    let (mut wire, transport) = Wire::connect();
    let server = Builder::new(Peer)
        .guard(|method| (method == "private").then(|| Error::new(-32069, "Forbidden")))
        .on_receive_request(|q: Echo, response, cx| {
            response.respond(q.value)?;
            cx.send_notification(Changed { value: q.value })
        });
    let peer = async {
        wire.send.unbounded_send(Ok("{".into())).expect("connected");
        assert_eq!(wire.next().await["error"]["code"], -32700);
        for (id, method, code) in [
            (3, "private", -32069),
            (4, "unknown", -32601),
            (5, "echo", -32602),
        ] {
            wire.send(json!({"jsonrpc":"2.0","method":method,"id":id,"params":{}}));
            let error = wire.next().await;
            assert_eq!(error["id"], id);
            assert_eq!(error["error"]["code"], code);
        }
        wire.send(json!({"jsonrpc":"2.0","method":"no-listener"}));
        wire.send(json!({"jsonrpc":"2.0","method":"echo","id":"local-1","params":{"value":7}}));
        assert_eq!(
            wire.next().await,
            json!({"jsonrpc":"2.0","id":"local-1","result":7})
        );
        assert_eq!(
            wire.next().await,
            json!({"jsonrpc":"2.0","method":"changed","params":{"value":7}})
        );
        drop(wire);
    };
    let (result, ()) = tokio::join!(server.connect_to(transport), peer);
    result.expect("clean disconnect");
}

#[tokio::test]
async fn concurrent_replies_match_ids_and_peer_errors_cannot_forge_disconnect() {
    let (mut wire, transport) = Wire::connect();
    let peer = async {
        let one = wire.next().await;
        let two = wire.next().await;
        assert_ne!(one["id"], two["id"]);
        wire.send(json!({"jsonrpc":"2.0","id":two["id"],"result":24}));
        wire.send(json!({"jsonrpc":"2.0","id":one["id"],"error":{"code":-32603,"message":"Connection closed","disconnected":true,"data":{"test":true}}}));
        drop(wire);
    };
    let client = Builder::new(Peer).connect_with(transport, |cx| async move {
        let (one, two) =
            tokio::join!(biased; cx.send_request(Echo{value:12}),cx.send_request(Echo{value:24}));
        let error = one.expect_err("peer error");
        assert!(!error.is_disconnected());
        assert_eq!(error.data, Some(json!({"test":true})));
        assert_eq!(two?, 24);
        Ok(())
    });
    let (result, ()) = tokio::join!(client, peer);
    result.expect("final responses delivered before EOF");
}

#[tokio::test]
async fn withdrawn_request_cancels_only_its_own_responder() {
    let (client, server) = Transport::pair();
    let (started, mut waiting) = tokio::sync::mpsc::unbounded_channel();
    let server = Builder::new(Peer)
        .on_receive_request(move |q: Echo, response, cx| {
            if q.value == 1 {
                let _ = started.send(response.cancellation());
                cx.spawn(async move {
                    response.cancellation().cancelled().await;
                    drop(response);
                    Ok(())
                })
            } else {
                response.respond(q.value)
            }
        })
        .connect_to(server);
    let client = Builder::new(Peer).connect_with(client, |cx| async move {
        let token = tokio::select! {
            token=waiting.recv()=>token.expect("request started"),
            _=cx.send_request(Echo{value:1})=>panic!("request should remain pending"),
        };
        token.cancelled().await;
        assert_eq!(cx.send_request(Echo { value: 2 }).await?, 2);
        Ok(())
    });
    let (first, second) = tokio::join!(server, client);
    first.expect("server");
    second.expect("client");
}

#[tokio::test]
async fn dropped_responder_returns_internal_error_without_losing_connection() {
    let (client, server) = Transport::pair();
    let server = Builder::new(Peer)
        .on_receive_request(|q: Echo, response, _| {
            if q.value == 0 {
                return Ok(());
            }
            response.respond(q.value)
        })
        .connect_to(server);
    let client = Builder::new(Peer).connect_with(client, |cx| async move {
        assert_eq!(
            cx.send_request(Echo { value: 0 }).await,
            Err(Error::internal_error())
        );
        assert_eq!(cx.send_request(Echo { value: 1 }).await?, 1);
        Ok(())
    });
    let (first, second) = tokio::join!(server, client);
    first.expect("server");
    second.expect("client");
}
