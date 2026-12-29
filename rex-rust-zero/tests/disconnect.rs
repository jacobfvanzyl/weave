// Synthetic WebSocket peers. No installed Rex, user terminal or real ticket.
use futures_util::SinkExt;
use futures_util::StreamExt;
use rex_rust_zero::Command;
use rex_rust_zero::Error;
use rex_rust_zero::Event;
use rex_rust_zero::Result;
use rex_rust_zero::inspect;
use rex_rust_zero::transport::Channel;
use rex_rust_zero::transport::Route;
use serde_json::Value;
use serde_json::json;
use std::time::Duration;
use tokio::io::DuplexStream;
use tokio::io::duplex;
use tokio::sync::mpsc;
use tokio::time::timeout;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::protocol::Role;

type Socket = WebSocketStream<DuplexStream>;
struct Mock(mpsc::Sender<(Channel, Socket)>);
impl Route for Mock {
    type Io = DuplexStream;
    async fn open(&self, channel: Channel) -> Result<Socket> {
        let (a, b) = duplex(4096);
        let server = Socket::from_raw_socket(a, Role::Server, None).await;
        assert!(self.0.send((channel, server)).await.is_ok());
        Ok(Socket::from_raw_socket(b, Role::Client, None).await)
    }
}

async fn request(ws: &mut Socket) -> Value {
    let msg = ws.next().await.unwrap().unwrap();
    serde_json::from_str(msg.to_text().unwrap()).unwrap()
}

async fn respond(ws: &mut Socket, method: &str, payload: Value) {
    let req = request(ws).await;
    assert_eq!(req["method"], method);
    ws.send(Message::text(r#"{"type":"event","payload":{}}"#))
        .await
        .unwrap();
    let reply = json!({"type":"response","id":req["id"],"payload":payload});
    ws.send(Message::text(reply.to_string())).await.unwrap();
}

async fn server(mut sockets: mpsc::Receiver<(Channel, Socket)>) {
    for attempt in 0..2 {
        let (channel, mut control) = sockets.recv().await.unwrap();
        assert!(matches!(channel, Channel::Control));
        assert_eq!(request(&mut control).await["api_revision"], 64);
        control
            .send(Message::text(r#"{"type":"welcome","api_revision":64}"#))
            .await
            .unwrap();
        let session = json!({"session_id":"s","label":"Example"});
        respond(
            &mut control,
            "session.bootstrap",
            json!({"client_id":"c","attach_all":{"sessions":[session]},
          "attached_sessions":[{"session":session}]}),
        )
        .await;
        respond(&mut control, "hosts.list", json!({"hosts":null})).await;
        respond(&mut control,"session.view",json!({"revision":4,"session_id":"s","active_window_id":"w",
          "windows":[{"window_id":"w","focused_block_id":"b","layers":[{"blocks":[
            {"block_id":"off","availability":{},"creator_name":"com.superlogical.terminal","flavor":"com.superlogical.terminal.shell"},
            {"block_id":"b","creator_name":"com.superlogical.terminal","flavor":"com.superlogical.terminal.shell"}
          ]}]}]})).await;
        respond(
            &mut control,
            "data.connect",
            json!({"ticket":"AAAAAAAAAAAAAAAAAAAAAA"}),
        )
        .await;
        let (channel, mut data) = sockets.recv().await.unwrap();
        assert!(matches!(channel, Channel::Data));
        assert_eq!(data.next().await.unwrap().unwrap().len(), 17);
        let mut welcome = vec![0; 32];
        welcome[0] = 0x81;
        welcome[24] = 1;
        data.send(Message::binary(welcome)).await.unwrap();
        for bytes in [
            b"GHOSTSNP\x01\x00".as_slice(),
            &[6, 0, 0, 0, 0, 0, 0, 0, 0, 0],
        ] {
            data.send(Message::binary(bytes.to_vec())).await.unwrap();
        }
        if attempt == 0 {
            respond(
                &mut control,
                "session.own_block",
                json!({"blocks":[{"block_id":"b","owner":"c"}]}),
            )
            .await;
            let write = request(&mut control).await;
            assert_eq!(write["method"], "com.superlogical.terminal.input");
            assert_eq!(write["payload"]["args"]["parts"][0]["text"], "first\r");
            // Drop both sockets after observing the first write, before ack.
        } else {
            // A new attachment may read output but must never send either line.
            assert!(
                timeout(Duration::from_millis(75), control.next())
                    .await
                    .is_err()
            );
            data.send(Message::binary(b"fresh".to_vec())).await.unwrap();
            let _ = control.next().await;
        }
    }
}

#[tokio::test(flavor = "current_thread")]
async fn uncertain_write_and_unsent_tail_do_not_cross_reconnect() {
    timeout(Duration::from_secs(3), async {
        let (tx, rx) = mpsc::channel(2);
        let peer = tokio::spawn(server(rx));
        let route = Mock(tx);
        for attempt in 0..2 {
            let attachment = inspect(&route, "s").await.unwrap();
            assert_eq!(attachment.view.select(None).unwrap().block_id, "b");
            assert!(attachment.view.select(Some("off")).is_none());
            assert!(attachment.view.select(Some("gone")).is_none());
            let terminal = attachment.attach("b").await.unwrap();
            let (commands, rx) = mpsc::channel(2);
            let (events, mut out) = mpsc::channel(2);
            let running = tokio::spawn(terminal.run(rx, events));
            assert!(matches!(out.recv().await, Some(Event::Snapshot(_))));
            if attempt == 0 {
                assert!(
                    commands
                        .send(Command::Input {
                            text: "first\rsecond\r".into()
                        })
                        .await
                        .is_ok()
                );
                assert!(matches!(running.await.unwrap(), Err(Error::Uncertain)));
            } else {
                assert_eq!(out.recv().await, Some(Event::Output(b"fresh".to_vec())));
                drop(commands);
                running.await.unwrap().unwrap();
            }
        }
        peer.await.unwrap();
    })
    .await
    .unwrap();
}
