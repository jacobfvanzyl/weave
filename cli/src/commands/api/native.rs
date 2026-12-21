//! Carry native v2 frames over the Dispatcher's authenticated client channel.
//! No Host hello, agent launch or local transcript.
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
use weave_host_protocol::dispatcher::DIRECTORY_ROUTE;
use weave_host_protocol::dispatcher::NATIVE_DIRECTORY;
use weave_host_protocol::dispatcher::NATIVE_THREADS;
use weave_host_protocol::dispatcher::ResolveThreadRequest;
use weave_host_protocol::dispatcher::ThreadPlacementsRequest;
use weave_host_protocol::threads::ThreadId;
use weave_host_protocol::threads::is_weave_id;
use weave_remote::pairing::random_id;
use weave_thread_protocol::v2::Action;
use weave_thread_protocol::v2::Answer;
use weave_thread_protocol::v2::Body;
use weave_thread_protocol::v2::Change;
use weave_thread_protocol::v2::Content;
use weave_thread_protocol::v2::Cursor;
use weave_thread_protocol::v2::DirectoryReply;
use weave_thread_protocol::v2::DirectoryRequest;
use weave_thread_protocol::v2::Frame;
use weave_thread_protocol::v2::Item;
use weave_thread_protocol::v2::Protocol;
use weave_thread_protocol::v2::Rejection;
use weave_thread_protocol::v2::ResourceAction;
use weave_thread_protocol::v2::ResourceResult;
use weave_thread_protocol::v2::TreeAction;

use super::call::Call;
use crate::dispatcher;
use crate::host::client_info;
use crate::paired;

pub(super) const WAIT: Duration = Duration::from_secs(30);
const REQUEST_LIMIT: usize = 128 * 1024;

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

pub(super) struct View {
    id: String,
    wire: Carried,
}

impl View {
    pub(super) async fn open(id: String) -> anyhow::Result<Self> {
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

    pub(super) async fn send(&mut self, body: Body) -> anyhow::Result<()> {
        write(
            &mut self.wire,
            &Frame {
                protocol: Protocol::V2,
                thread_id: self.id.clone(),
                body,
            },
            REQUEST_LIMIT,
        )
        .await
    }

    pub(super) async fn receive(&mut self) -> anyhow::Result<Body> {
        let frame: Frame = read(&mut self.wire).await?;
        ensure!(frame.thread_id == self.id, "wrong Thread in reply");
        if let Body::ResetRequired { .. } = frame.body {
            bail!("stale cursor, replay without --after");
        }
        Ok(frame.body)
    }
}

async fn write(
    wire: &mut Carried,
    value: &impl serde::Serialize,
    limit: usize,
) -> anyhow::Result<()> {
    let mut line = serde_json::to_string(value)?;
    ensure!(line.len() <= limit, "Thread request too large");
    match wire {
        Carried::Socket(_, w) => {
            line.push('\n');
            w.write_all(line.as_bytes()).await?;
        }
        Carried::WebSocket(ws) => ws.send(Message::Text(line.into())).await?,
    }
    Ok(())
}

async fn read<T: serde::de::DeserializeOwned>(wire: &mut Carried) -> anyhow::Result<T> {
    let frame: T = match wire {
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
    Ok(frame)
}

// Directory replies have no request IDs. Keep one request in flight at a
// time and discard the connection on error, including a timeout.
pub(super) struct Directory(Carried);

struct DirectoryTarget {
    via: Via,
    stream: bool,
    library: bool,
}

pub(super) enum FileSource {
    Stream(Via),
    Paged(Directory),
}

impl Directory {
    pub(super) async fn connect() -> anyhow::Result<Self> {
        let DirectoryTarget { via, .. } = Self::target().await?;
        Self::open(&via).await
    }

    async fn target() -> anyhow::Result<DirectoryTarget> {
        let (api, via) = timeout(WAIT, connect()).await??;
        ensure!(
            api.hello().features.iter().any(|s| s == NATIVE_DIRECTORY),
            "Dispatcher has no native Thread directory. Configure a v2 directory for native runs and Bots."
        );
        let stream = api
            .hello()
            .features
            .iter()
            .any(|s| s == weave_host_client::download::FEATURE);
        let library = api.hello().features.iter().any(|f| f == "treeLibraryV1");
        api.shutdown().await;
        Ok(DirectoryTarget {
            via,
            stream,
            library,
        })
    }

    // Preserve local Dispatcher precedence and verify the remote identity
    // before disclosing a path. Never fall back after a refused download.
    pub(super) async fn file_source() -> anyhow::Result<FileSource> {
        let DirectoryTarget { via, stream, .. } = Self::target().await?;
        if stream && matches!(via, Via::Paired { .. }) {
            Ok(FileSource::Stream(via))
        } else {
            Ok(FileSource::Paged(Self::open(&via).await?))
        }
    }

    async fn open(via: &Via) -> anyhow::Result<Self> {
        let (wire, opened) = timeout(
            WAIT,
            carry::open(
                via,
                &client_info("weave-cli"),
                DIRECTORY_ROUTE,
                CarriedStream::Host,
            ),
        )
        .await??;
        ensure!(
            opened.host_id == DIRECTORY_ROUTE,
            "Dispatcher changed directory"
        );
        Ok(Self(wire))
    }

    pub(super) async fn request(
        &mut self,
        input: DirectoryRequest,
    ) -> anyhow::Result<DirectoryReply> {
        let timeout_duration = if matches!(
            input,
            DirectoryRequest::Library {
                action: weave_thread_protocol::v2::TreeLibraryAction::ForkTree { .. }
            } | DirectoryRequest::ProjectGit { .. }
                | DirectoryRequest::Command {
                    action: weave_thread_protocol::v2::CommandAction::Attach { .. }
                }
        ) {
            Duration::from_secs(180)
        } else {
            WAIT
        };
        timeout(timeout_duration, async {
            // One 256 KiB write needs room for its base64 and JSON envelope.
            let limit = match &input {
                DirectoryRequest::Tree {
                    action: TreeAction::Write { .. },
                }
                | DirectoryRequest::ProjectTree {
                    action: TreeAction::Write { .. },
                    ..
                } => 384 * 1024,
                _ => REQUEST_LIMIT,
            };
            write(&mut self.0, &input, limit).await?;
            match read(&mut self.0).await? {
                DirectoryReply::Error { message } => bail!("Thread directory: {message}"),
                reply => Ok(reply),
            }
        })
        .await?
    }
}

pub(super) async fn request(input: DirectoryRequest) -> anyhow::Result<DirectoryReply> {
    Directory::connect().await?.request(input).await
}

enum Operation {
    Resources(Option<String>),
    Inspect,
    Events {
        after: Option<Cursor>,
        follow: bool,
    },
    Submit {
        generation: Option<String>,
        key: String,
        mutation: Mutation,
    },
}

pub(super) async fn execute(call: Call) -> anyhow::Result<ExitCode> {
    let prompt = |text| vec![Content::Text { text }];
    let (id, op) = match call {
        Call::ThreadResources { thread_id, tree } => (thread_id, Operation::Resources(tree)),
        Call::ThreadUseResources {
            thread_id,
            tree,
            choice,
            expected,
            key,
            generation,
        } => (
            thread_id,
            Operation::Submit {
                key,
                generation,
                mutation: Mutation::Owner(Change::UseResources {
                    choice,
                    expected,
                    tree,
                }),
            },
        ),
        Call::TemplateList {}
        | Call::TemplateShow { .. }
        | Call::TemplateCreate { .. }
        | Call::TemplateRevise { .. } => return super::templates::execute(call).await,
        Call::ThreadUseTemplate {
            thread_id,
            template,
            expected,
            generation,
            key,
        } => (
            thread_id,
            Operation::Submit {
                key,
                generation,
                mutation: Mutation::Owner(Change::UseTemplate { template, expected }),
            },
        ),
        Call::ThreadSetHome {
            thread_id,
            session_id,
            key,
            generation,
        } => (
            thread_id,
            Operation::Submit {
                key,
                generation,
                mutation: Mutation::Owner(Change::SetHome { session_id }),
            },
        ),
        Call::ThreadDetachHome {
            thread_id,
            key,
            generation,
        } => (
            thread_id,
            Operation::Submit {
                key,
                generation,
                mutation: Mutation::Owner(Change::DetachHome {}),
            },
        ),
        Call::ThreadClose {
            thread_id,
            key,
            generation,
        } => (
            thread_id,
            Operation::Submit {
                key,
                generation,
                mutation: Mutation::Owner(Change::Close {}),
            },
        ),
        Call::ThreadRun { .. }
        | Call::BotList {}
        | Call::BotShow { .. }
        | Call::BotCreate { .. }
        | Call::BotPromote { .. }
        | Call::BotSend { .. } => return super::jobs::execute(call, true).await,
        Call::ProjectList {} => {
            let DirectoryReply::Projects { projects, links } =
                request(DirectoryRequest::Projects {}).await?
            else {
                bail!("expected a list of Projects")
            };
            println!("{}", json!({"projects":projects,"links":links}));
            return Ok(ExitCode::SUCCESS);
        }
        Call::ProjectCreate { key, name } => {
            let reply = request(DirectoryRequest::CreateProject {
                key: key.clone(),
                name: name.clone(),
            })
            .await
            .with_context(|| format!("retry Project creation with --key {key:?}"))?;
            let DirectoryReply::Project {
                project,
                key: returned,
            } = reply
            else {
                bail!("expected a Project")
            };
            ensure!(
                key == returned
                    && project.name == name
                    && weave_host_client::download::valid_project(&project.id),
                "invalid Project receipt"
            );
            println!("{}", json!({"project":project,"key":key}));
            return Ok(ExitCode::SUCCESS);
        }
        Call::ThreadCreate { .. } | Call::ProjectThread { .. } => {
            let (key, creation) = match call {
                Call::ThreadCreate { key, template } => {
                    // Negotiate on the same authenticated connection. Never
                    // downgrade a rejected creation or lose a retry receipt.
                    let target = Directory::target().await?;
                    let mut directory = Directory::open(&target.via).await?;
                    if target.library {
                        return super::library::thread_on(&mut directory, key, None, template)
                            .await;
                    }
                    let reply = directory
                        .request(DirectoryRequest::Create {
                            key: key.clone(),
                            template,
                        })
                        .await
                        .with_context(|| format!("retry creation with --key {key:?}"))?;
                    return created(key, reply);
                }
                Call::ProjectThread {
                    project,
                    key,
                    template,
                } => (
                    key.clone(),
                    DirectoryRequest::ProjectThread {
                        project,
                        key,
                        template,
                    },
                ),
                _ => unreachable!(),
            };
            let reply = request(creation)
                .await
                .with_context(|| format!("retry creation with --key {key:?}"))?;
            return created(key, reply);
        }
        Call::Whoami {} | Call::ThreadList {} => {
            let (api, via) = timeout(WAIT, connect()).await??;
            let hello = api.hello();
            if matches!(call, Call::Whoami {}) {
                println!(
                    "{}",
                    json!({"caller":"person", "dispatcherId":hello.id, "device":hello.device})
                );
            } else if hello.features.iter().any(|s| s == NATIVE_DIRECTORY) {
                let DirectoryReply::List { thread_ids } = Directory::open(&via)
                    .await?
                    .request(DirectoryRequest::List {})
                    .await?
                else {
                    bail!("expected Thread inventory")
                };
                println!("{}", json!({"threadIds":thread_ids}));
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
            Operation::Submit {
                generation,
                mutation: Mutation::Turn(
                    key.clone(),
                    Action::Submit {
                        prompt: prompt(text),
                    },
                ),
                key,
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
            Operation::Submit {
                generation,
                mutation: Mutation::Turn(
                    turn_id,
                    Action::Steer {
                        prompt: prompt(text),
                    },
                ),
                key,
            },
        ),
        Call::ThreadCancel {
            thread_id,
            turn_id,
            key,
            generation,
        } => (
            thread_id,
            Operation::Submit {
                generation,
                mutation: Mutation::Turn(turn_id, Action::Cancel {}),
                key,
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
            Operation::Submit {
                generation,
                mutation: Mutation::Turn(
                    turn_id,
                    Action::Answer {
                        request_id,
                        answer: Answer::Text { text },
                    },
                ),
                key,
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
            Operation::Submit {
                generation,
                mutation: Mutation::Turn(
                    turn_id,
                    Action::Answer {
                        request_id,
                        answer: Answer::Decision { allow },
                    },
                ),
                key,
            },
        ),
        other => {
            match other.directory().context("unimplemented operation")? {
                DirectoryRequest::Library { action } => {
                    println!(
                        "{}",
                        serde_json::to_string(&super::library::send(action).await?)?
                    );
                }
                DirectoryRequest::Command { action } => {
                    println!("{}", serde_json::to_string(&super::execute(action).await?)?)
                }
                DirectoryRequest::Compute { action } => {
                    println!(
                        "{}",
                        serde_json::to_string(&super::compute(*action).await?)?
                    )
                }
                DirectoryRequest::Process { action } => {
                    println!("{}", serde_json::to_string(&super::process(action).await?)?)
                }
                DirectoryRequest::ProjectProcess { project, action } => println!(
                    "{}",
                    serde_json::to_string(&super::project_process(Some(project), action).await?)?
                ),
                DirectoryRequest::ProjectGit { project, action } => println!(
                    "{}",
                    serde_json::to_string(&super::git::send(&project, action).await?)?
                ),
                DirectoryRequest::ProjectTree { project, action } => println!(
                    "{}",
                    serde_json::to_string(&super::tree::send(Some(project), action).await?)?
                ),
                DirectoryRequest::Tree { action } => println!(
                    "{}",
                    serde_json::to_string(&super::tree::send(None, action).await?)?
                ),
                _ => bail!("unimplemented directory action"),
            }
            return Ok(ExitCode::SUCCESS);
        }
    };
    let mut view = timeout(WAIT, View::open(id)).await??;
    let after = match &op {
        Operation::Events { after, .. } => after.clone(),
        _ => None,
    };
    view.send(Body::Attach { after }).await?;
    let mut request = None;
    let mut last_assistant = None;
    let state = loop {
        let body = timeout(WAIT, view.receive()).await??;
        if matches!(op, Operation::Events { .. }) {
            println!("{}", serde_json::to_string(&body)?);
        }
        match body {
            Body::State { .. } => break body,
            Body::Entry { item, .. } => match &item {
                Item::Assistant { text } => last_assistant = Some(text.clone()),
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
        Operation::Resources(tree) => {
            let key = random_id(16);
            let choices = timeout(WAIT, async {
                view.send(Body::Resource {
                    key: key.clone(),
                    generation: head.generation.clone(),
                    action: ResourceAction::Resources { tree },
                })
                .await?;
                loop {
                    match view.receive().await? {
                        Body::ResourceResult { key: k, result } if k == key => {
                            let ResourceResult::Resources { choices } = *result else {
                                bail!("resource selection unavailable for this Thread")
                            };
                            return Ok(choices);
                        }
                        Body::State { head: cursor, .. } | Body::Entry { cursor, .. }
                            if cursor.generation == head.generation => {}
                        _ => bail!("unexpected resource reply"),
                    }
                }
            })
            .await??;
            println!("{}", serde_json::to_string(&choices)?);
        }
        Operation::Inspect => {
            let pending_request = request
                .filter(|(id, _)| Some(id) == pending.as_ref())
                .map(|(_, item)| item);
            println!(
                "{}",
                json!({"threadId": view.id, "state":state, "request":pending_request,"lastAssistant":last_assistant})
            );
        }
        Operation::Events { follow, .. } => {
            if follow
                && !matches!(
                    state,
                    Body::State {
                        closed: true,
                        active: None,
                        ..
                    }
                )
            {
                loop {
                    let body = view.receive().await?;
                    ensure!(
                        matches!(body, Body::Entry { .. } | Body::State { .. }),
                        "unexpected Thread event"
                    );
                    println!("{}", serde_json::to_string(&body)?);
                    if matches!(
                        body,
                        Body::State {
                            closed: true,
                            active: None,
                            ..
                        }
                    ) {
                        break;
                    }
                }
            }
        }
        Operation::Submit {
            key,
            generation,
            mutation,
        } => {
            let receipt = submit(&mut view, head, generation, key, mutation, |_, _| {}).await?;
            println!("{receipt}");
        }
    }
    Ok(ExitCode::SUCCESS)
}

pub(super) enum Mutation {
    Turn(String, Action),
    Owner(Change),
}

pub(super) async fn submit(
    view: &mut View,
    head: &Cursor,
    generation: Option<String>,
    key: String,
    mutation: Mutation,
    mut observe: impl FnMut(u64, &Item),
) -> anyhow::Result<serde_json::Value> {
    ensure!(
        generation.as_ref().is_none_or(|g| g == &head.generation),
        "Thread generation changed, inspect it before issuing a new command"
    );
    let mut receipt =
        json!({"threadId":view.id,"key":key,"generation":head.generation,"accepted":true});
    let command = match mutation {
        Mutation::Turn(turn_id, action) => {
            receipt["turnId"] = json!(turn_id);
            Body::Command {
                generation: head.generation.clone(),
                key: key.clone(),
                turn_id,
                action,
            }
        }
        Mutation::Owner(change) => Body::Manage {
            generation: head.generation.clone(),
            key: key.clone(),
            change,
        },
    };
    // Never submit again on transport loss. Report even an auto-generated
    // key so the caller can safely retry against the same authority.
    let result = timeout(WAIT, async {
        view.send(command).await?;
        loop {
            match view.receive().await? {
                Body::Accepted { key: k } if k == key => return Ok(None),
                Body::Rejected { key: k, reason } if k == key => return Ok(Some(reason)),
                Body::Entry { cursor, item } if cursor.generation == head.generation => {
                    observe(cursor.entry_id, &item);
                }
                Body::State { head: current, .. } if current.generation == head.generation => {}
                _ => bail!("unexpected Thread command receipt"),
            }
        }
    })
    .await;
    match result {
        Ok(Ok(None)) => Ok(receipt),
        Ok(Ok(Some(Rejection::InferenceBlocked))) => {
            bail!("ChatGPT inference is blocked. The prompt was not queued.")
        }
        Ok(Ok(Some(reason))) => bail!("command rejected ({reason:?})"),
        other => bail!(
            "missing receipt ({other:?}), retry identical arguments with --key {key:?} --generation {:?}",
            head.generation
        ),
    }
}

fn created(key: String, reply: DirectoryReply) -> anyhow::Result<ExitCode> {
    let DirectoryReply::Created {
        key: returned,
        thread_id,
    } = reply
    else {
        bail!("expected creation receipt")
    };
    ensure!(
        returned == key && is_weave_id(&ThreadId::new(thread_id.clone())),
        "invalid creation receipt"
    );
    println!("{}", json!({"threadId":thread_id,"key":key}));
    Ok(ExitCode::SUCCESS)
}
