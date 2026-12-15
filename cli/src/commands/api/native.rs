//! Carry native v2 frames over the Dispatcher's authenticated client channel.
//! No Host hello, agent launch, compute selection or local transcript.
use std::process::ExitCode;
use std::time::Duration;

use anyhow::Context as _;
use anyhow::bail;
use anyhow::ensure;
use futures::SinkExt as _;
use futures::StreamExt as _;
use serde_json::json;
use tokio::io::AsyncBufReadExt as _;
use tokio::io::AsyncReadExt as _;
use tokio::io::AsyncWriteExt as _;
use tokio::time::timeout;
use tokio_tungstenite::tungstenite::Message;
use weave_dispatcher::client::DispatcherConnection;
use weave_host_client::carry;
use weave_host_client::carry::Carried;
use weave_host_client::carry::Via;
use weave_host_protocol::dispatcher::CarriedStream;
use weave_host_protocol::dispatcher::NATIVE_THREADS;
use weave_host_protocol::dispatcher::ResolveThreadRequest;
use weave_host_protocol::dispatcher::ThreadPlacementsRequest;
use weave_host_protocol::threads::ThreadId;
use weave_host_protocol::threads::is_weave_id;
use weave_thread_protocol::v2::Action;
use weave_thread_protocol::v2::Answer;
use weave_thread_protocol::v2::Body;
use weave_thread_protocol::v2::Content;
use weave_thread_protocol::v2::Cursor;
use weave_thread_protocol::v2::Frame;
use weave_thread_protocol::v2::Item;
use weave_thread_protocol::v2::Protocol;

use super::call::Call;
use crate::dispatcher;
use crate::host::client_info;
use crate::paired;

const WAIT: Duration = Duration::from_secs(30);

// A joined Host's service identity is not a person's device grant.
async fn connect() -> anyhow::Result<(DispatcherConnection, Via)> {
    let paths = dispatcher::paths()?;
    match dispatcher::connect_here(&paths).await {
        Ok(connection) => Ok((connection, Via::Socket(paths.socket()))),
        Err(error) => {
            let Some(device) = dispatcher::remote_pairing()? else {
                return Err(error);
            };
            let connection = paired::connect(&device).await?;
            Ok((
                connection,
                Via::Paired {
                    url: device.url,
                    dispatcher_id: device.dispatcher_id,
                    device_id: device.device_id,
                    key: paired::key()?,
                },
            ))
        }
    }
}

struct View {
    id: String,
    wire: Carried,
}

impl View {
    async fn open(id: String) -> anyhow::Result<Self> {
        let thread_id = ThreadId::new(id.clone());
        ensure!(
            is_weave_id(&thread_id),
            "expected a Weave Thread ID (wt-...)"
        );
        let (api, via) = connect().await?;
        let authority = api
            .send(ResolveThreadRequest {
                thread_id: thread_id.clone(),
                host_id: None,
            })
            .await?;
        api.shutdown().await;
        ensure!(
            authority.thread_id == thread_id && authority.runtime_version == 2,
            "incompatible Thread authority, native v2 required"
        );
        let (wire, opened) = carry::open(
            &via,
            &client_info("weave-cli"),
            &authority.host_id,
            CarriedStream::Host,
        )
        .await?;
        ensure!(
            opened.host_id == authority.host_id,
            "Dispatcher changed Thread authority"
        );
        Ok(Self { id, wire })
    }

    async fn send(&mut self, body: Body) -> anyhow::Result<()> {
        let mut line = serde_json::to_string(&Frame {
            protocol: Protocol::V2,
            thread_id: self.id.clone(),
            body,
        })?;
        ensure!(line.len() <= 128 * 1024, "Thread request too large");
        match &mut self.wire {
            Carried::Socket(_, w) => {
                line.push('\n');
                w.write_all(line.as_bytes()).await?;
            }
            Carried::WebSocket(ws) => ws.send(Message::Text(line.into())).await?,
        }
        Ok(())
    }

    async fn receive(&mut self) -> anyhow::Result<Body> {
        let frame: Frame = match &mut self.wire {
            Carried::Socket(r, _) => {
                let mut line = String::new();
                r.take(1024 * 1024 + 1).read_line(&mut line).await?;
                ensure!(line.ends_with('\n'), "incomplete Thread frame, reattach");
                serde_json::from_str(&line)?
            }
            Carried::WebSocket(ws) => loop {
                match ws.next().await.context("Thread disconnected")?? {
                    Message::Text(text) => break serde_json::from_str(&text)?,
                    Message::Ping(_) => ws.flush().await?,
                    Message::Pong(_) => {}
                    _ => bail!("Thread disconnected, reattach"),
                }
            },
        };
        ensure!(frame.thread_id == self.id, "wrong Thread in reply");
        if let Body::ResetRequired { .. } = frame.body {
            bail!("stale cursor, replay without --after");
        }
        Ok(frame.body)
    }
}

enum Operation {
    Inspect,
    Events {
        after: Option<Cursor>,
        follow: bool,
    },
    Command {
        generation: Option<String>,
        key: String,
        turn_id: String,
        action: Action,
    },
}

pub(super) async fn execute(call: Call) -> anyhow::Result<ExitCode> {
    let prompt = |text| vec![Content::Text { text }];
    let (id, op) = match call {
        Call::Whoami {} | Call::ThreadList {} => {
            let (api, _) = timeout(WAIT, connect()).await??;
            let hello = api.hello();
            if matches!(call, Call::Whoami {}) {
                println!(
                    "{}",
                    json!({"caller":"person", "dispatcherId":hello.id, "device":hello.device})
                );
            } else {
                ensure!(
                    hello.features.iter().any(|s| s == NATIVE_THREADS),
                    "Dispatcher advertises no native Threads"
                );
                let list = api.send(ThreadPlacementsRequest {}).await?;
                let ids: Vec<_> = list
                    .threads
                    .into_iter()
                    .filter(|t| t.authority.runtime_version == 2)
                    .map(|t| t.authority.thread_id)
                    .collect();
                println!("{}", json!({"threadIds":ids}));
            }
            api.shutdown().await;
            return Ok(ExitCode::SUCCESS);
        }
        Call::ThreadInspect { thread_id } => (thread_id, Operation::Inspect),
        Call::ThreadEvents {
            thread_id,
            after,
            follow,
        } => (
            thread_id,
            Operation::Events {
                after,
                follow: follow.unwrap_or(false),
            },
        ),
        Call::ThreadPrompt {
            thread_id,
            text,
            key,
            generation,
        } => (
            thread_id,
            Operation::Command {
                turn_id: key.clone(),
                key,
                generation,
                action: Action::Submit {
                    prompt: prompt(text),
                },
            },
        ),
        Call::ThreadSteer {
            thread_id,
            turn_id,
            text,
            key,
            generation,
        } => (
            thread_id,
            Operation::Command {
                key,
                generation,
                turn_id,
                action: Action::Steer {
                    prompt: prompt(text),
                },
            },
        ),
        Call::ThreadCancel {
            thread_id,
            turn_id,
            key,
            generation,
        } => (
            thread_id,
            Operation::Command {
                key,
                generation,
                turn_id,
                action: Action::Cancel {},
            },
        ),
        Call::ThreadAnswer {
            thread_id,
            turn_id,
            request_id,
            text,
            key,
            generation,
        } => (
            thread_id,
            Operation::Command {
                key,
                generation,
                turn_id,
                action: Action::Answer {
                    request_id,
                    answer: Answer::Text { text },
                },
            },
        ),
        Call::ThreadDecide {
            thread_id,
            turn_id,
            request_id,
            allow,
            key,
            generation,
        } => (
            thread_id,
            Operation::Command {
                key,
                generation,
                turn_id,
                action: Action::Answer {
                    request_id,
                    answer: Answer::Decision { allow },
                },
            },
        ),
    };
    let mut view = timeout(WAIT, View::open(id)).await??;
    let after = match &op {
        Operation::Events { after, .. } => after.clone(),
        _ => None,
    };
    view.send(Body::Attach { after }).await?;
    let mut request = None;
    let state = loop {
        let body = timeout(WAIT, view.receive()).await??;
        if matches!(op, Operation::Events { .. }) {
            println!("{}", serde_json::to_string(&body)?);
        }
        match body {
            Body::State { .. } => break body,
            Body::Entry { item, .. } => match &item {
                Item::Question { request_id, .. }
                | Item::ToolProposed {
                    approval_id: Some(request_id),
                    ..
                } => request = Some((request_id.clone(), item)),
                _ => {}
            },
            _ => bail!("unexpected Thread attach reply"),
        }
    };
    let Body::State { head, pending, .. } = &state else {
        bail!("missing Thread state")
    };
    match op {
        Operation::Inspect => {
            let pending_request = request
                .filter(|(id, _)| Some(id) == pending.as_ref())
                .map(|(_, item)| item);
            println!(
                "{}",
                json!({"threadId": view.id, "state":state, "request":pending_request})
            );
        }
        Operation::Events { follow, .. } => {
            if follow && !matches!(state, Body::State { closed: true, .. }) {
                loop {
                    let body = view.receive().await?;
                    ensure!(
                        matches!(body, Body::Entry { .. } | Body::State { .. }),
                        "unexpected Thread event"
                    );
                    println!("{}", serde_json::to_string(&body)?);
                    if matches!(body, Body::State { closed: true, .. }) {
                        break;
                    }
                }
            }
        }
        Operation::Command {
            key,
            generation,
            turn_id,
            action,
        } => {
            ensure!(
                generation.as_ref().is_none_or(|g| g == &head.generation),
                "Thread generation changed, inspect it before issuing a new command"
            );
            let command = Body::Command {
                generation: head.generation.clone(),
                key: key.clone(),
                turn_id: turn_id.clone(),
                action,
            };
            // Never submit again on transport loss. Report even an auto-generated
            // key so the caller can safely retry against the same authority.
            let result = timeout(WAIT, async {
                view.send(command).await?;
                loop {
                    match view.receive().await? {
                        Body::Accepted { key: k } if k == key => return Ok(None),
                        Body::Rejected { key: k, reason } if k == key => return Ok(Some(reason)),
                        Body::Entry { .. } | Body::State { .. } => {}
                        _ => bail!("unexpected Thread command receipt"),
                    }
                }
            })
            .await;
            match result {
                Ok(Ok(None)) => println!(
                    "{}",
                    json!({"threadId":view.id,"key":key,"generation":head.generation,"turnId":turn_id,"accepted":true})
                ),
                Ok(Ok(Some(reason))) => bail!("command rejected ({reason:?})"),
                other => bail!(
                    "missing receipt ({other:?}), retry identical arguments with --key {key:?} --generation {:?}",
                    head.generation
                ),
            }
        }
    }
    Ok(ExitCode::SUCCESS)
}
