//! The two roles over Weave JSON-RPC: typed requests reach a Host's handlers,
//! and what nobody handles falls through as the protocol says.

#![allow(clippy::expect_used)]

use weave_rpc::Builder;

use weave_rpc::ConnectionTo;
use weave_rpc::Error;

use pretty_assertions::assert_eq;
use serde::Deserialize;
use serde::Serialize;
use weave_host_protocol::Host;
use weave_host_protocol::HostClient;
use weave_host_protocol::PROTOCOL_VERSION;
use weave_host_protocol::VersionRange;
use weave_host_protocol::hello::Auth;
use weave_host_protocol::hello::ClientInfo;
use weave_host_protocol::hello::HelloRequest;
use weave_host_protocol::hello::HelloResponse;
use weave_host_protocol::hello::HostInfo;

/// A method this Host doesn't have.
#[derive(Clone, Debug, Serialize, Deserialize)]
struct LaterRequest {}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Later {}

#[tokio::test]
async fn a_client_reaches_a_hosts_handlers() {
    let (client_end, host_end) = weave_rpc::Transport::pair();
    tokio::spawn(
        Builder::new(Host)
            .on_receive_request(move |request: HelloRequest, responder, _cx| {
                responder.respond(HelloResponse {
                    protocol: request
                        .protocol
                        .highest_common(VersionRange::supported())
                        .unwrap_or_default(),
                    client_id: "c1".to_owned(),
                    host: HostInfo {
                        id: "h1".to_owned(),
                        version: "test".to_owned(),
                        pid: 1,
                        started_at: 0,
                        projects_root: None,
                    },
                    features: Vec::new(),
                    device: None,
                })
            })
            .connect_to(host_end),
    );
    Builder::new(HostClient)
        .connect_with(client_end, async |cx: ConnectionTo<Host>| {
            let hello = cx
                .send_request(HelloRequest {
                    protocol: VersionRange::supported(),
                    client: ClientInfo {
                        name: "test".to_owned(),
                        version: "0".to_owned(),
                    },
                    auth: Auth::Local,
                })
                .await
                .expect("hello answered");
            assert_eq!(hello.protocol, PROTOCOL_VERSION);
            assert_eq!(hello.client_id, "c1");

            let unknown = cx
                .send_request(LaterRequest {})
                .await
                .expect_err("no handler");
            assert_eq!(unknown.code, Error::method_not_found().code);
            Ok(())
        })
        .await
        .expect("the connection runs");
}

weave_rpc::request!(LaterRequest, "host/later", Later);
