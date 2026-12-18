//! Real client proof against the isolated Worker in durable/cloud/test.
//! Deliberately use a memory-only key. Do not consult the installed pairing.
use futures::SinkExt as _;
use futures::StreamExt as _;
use serde_json::Value;
use serde_json::json;
use tokio_tungstenite::tungstenite::Message;
use weave_host_client::carry;
use weave_host_client::carry::Carried;
use weave_host_client::carry::Via;
use weave_host_client::remote::DeviceKey;
use weave_host_protocol::dispatcher::CarriedStream;
use weave_host_protocol::hello::ClientInfo;

#[tokio::test]
#[ignore = "run with npm run test:cloud --prefix durable"]
async fn paired_client() {
    let url = std::env::var("WEAVE_TEST_CLOUD_URL").unwrap();
    assert!(
        url.strip_prefix("ws://127.0.0.1:")
            .unwrap()
            .parse::<u16>()
            .is_ok()
    );
    let code = std::env::var("WEAVE_TEST_CLOUD_CODE").unwrap();
    let key = DeviceKey::generate();
    let client = ClientInfo {
        name: "pilot".into(),
        version: "0".into(),
    };
    let (_, paired) = carry::pair(&url, &client, &code, "Test Mac", &key)
        .await
        .unwrap();
    let id = paired.device.unwrap().id;
    let (_, hello) = carry::api(&url, &client, &paired.id, &id, &key)
        .await
        .unwrap();
    assert!(
        hello
            .features
            .iter()
            .any(|feature| feature == "nativeDirectoryV1")
    );
    let via = Via::Paired {
        url,
        dispatcher_id: paired.id,
        device_id: id,
        key,
    };
    let directory = "runtime:durable:directory";
    let (Carried::WebSocket(mut ws), _) =
        carry::open(&via, &client, directory, CarriedStream::Host)
            .await
            .unwrap()
    else {
        panic!("expected WebSocket")
    };
    ws.send(Message::text(
        json!({"kind":"create","key":"from-rust"}).to_string(),
    ))
    .await
    .unwrap();
    let frame = ws.next().await.unwrap().unwrap();
    let created: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
    let id = created["threadId"].as_str().unwrap();
    let route = format!("runtime:durable:{id}");
    let (Carried::WebSocket(mut ws), _) = carry::open(&via, &client, &route, CarriedStream::Host)
        .await
        .unwrap()
    else {
        panic!("expected WebSocket")
    };
    ws.send(Message::text(
        json!({"protocol":"weave.thread.v2","threadId":id,"body":{"kind":"attach"}}).to_string(),
    ))
    .await
    .unwrap();
    while let Some(Ok(frame)) = ws.next().await {
        let reply: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
        assert_eq!(reply["threadId"], id);
        if reply["body"]["kind"] == "state" {
            return;
        }
    }
    panic!("missing initial state")
}
