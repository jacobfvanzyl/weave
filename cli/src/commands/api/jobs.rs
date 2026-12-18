//! A headless run and a Bot message are both ordinary Thread submissions.
//! The directory reserves an ID. Only Pi admits, queues and executes work.
use std::process::ExitCode;

use anyhow::Context as _;
use anyhow::bail;
use anyhow::ensure;
use clap::Args;
use clap::Subcommand;
use serde_json::json;
use tokio::time::timeout;
use weave_thread_protocol::v2::Action;
use weave_thread_protocol::v2::Body;
use weave_thread_protocol::v2::Content;
use weave_thread_protocol::v2::DirectoryReply;
use weave_thread_protocol::v2::DirectoryRequest;
use weave_thread_protocol::v2::Item;
use weave_thread_protocol::v2::NamedThread;
use weave_thread_protocol::v2::Queued;
use weave_thread_protocol::v2::ToolOutcome;
use weave_thread_protocol::v2::TurnOutcome;

use super::call::Call;
use super::native::Mutation;
use super::native::View;
use super::native::WAIT;
use super::native::request;
use super::native::submit;
use crate::args::prompt_text;
use crate::exit::Status;
use crate::turn::parse_timeout;

fn key() -> String {
    format!("cmd-{}", weave_remote::pairing::random_id(16))
}

#[derive(Args)]
pub struct Prompt {
    /// A prompt, or read from stdin with - or no text.
    text: Vec<String>,
    /// Reuse only with the identical prompt and target.
    #[arg(long, default_value_t = key(), hide_default_value = true)]
    key: String,
    /// Pin the inspected Thread generation when retrying.
    #[arg(long)]
    generation: Option<String>,
    /// Print the Thread ID immediately after admission.
    #[arg(long, conflicts_with = "timeout")]
    detach: bool,
    /// Stop waiting after this duration (e.g. 30s). Work continues.
    #[arg(long)]
    timeout: Option<String>,
    /// Print a single JSON receipt with the result when available.
    #[arg(long)]
    json: bool,
}

#[derive(Args)]
pub struct Run {
    /// Submit to this native Thread instead of creating one.
    #[arg(long, value_name = "THREAD_ID")]
    resume: Option<String>,
    #[command(flatten)]
    prompt: Prompt,
}

#[derive(Args)]
pub struct Bots {
    #[command(subcommand)]
    command: Option<BotCommand>,
}

#[derive(Subcommand)]
enum BotCommand {
    /// List named Threads.
    #[command(alias = "ls")]
    List,
    /// Reserve a long-lived Thread. Its name and instructions stay with it.
    Add {
        name: String,
        /// Standing instructions for Pi. Never include credentials.
        #[arg(long, alias = "job")]
        instructions: Option<String>,
        /// Pin this exact Template revision (name@version).
        #[arg(long)]
        template: Option<String>,
        /// Retry the same reservation.
        #[arg(long, default_value_t = key(), hide_default_value = true)]
        key: String,
    },
    /// Turn an open personal Thread into a Bot. Keeps its queue and starts no work.
    Promote {
        /// ID of the existing personal Thread.
        thread_id: String,
        /// A unique, permanent Bot name.
        name: String,
        /// Standing instructions starting next turn. Never include credentials.
        #[arg(long)]
        instructions: Option<String>,
        /// Retry this exact change after a lost reply.
        #[arg(long, default_value_t = key(), hide_default_value = true)]
        key: String,
    },
    /// Look up the Thread ID by name.
    Show { bot: String },
    /// Run a prompt on this Bot's Thread.
    Send {
        bot: String,
        #[command(flatten)]
        prompt: Prompt,
    },
}

pub async fn run(args: Run) -> anyhow::Result<ExitCode> {
    let p = args.prompt;
    execute(
        Call::ThreadRun {
            text: prompt_text(&p.text)?,
            key: p.key,
            thread_id: args.resume,
            generation: p.generation,
            detach: Some(p.detach),
            timeout: p.timeout,
        },
        p.json,
    )
    .await
}

pub async fn bots(args: Bots) -> anyhow::Result<ExitCode> {
    let call = match args.command.unwrap_or(BotCommand::List) {
        BotCommand::List => Call::BotList {},
        BotCommand::Show { bot } => Call::BotShow { bot },
        BotCommand::Add {
            name,
            template,
            instructions,
            key,
        } => Call::BotCreate {
            name,
            template,
            instructions,
            key,
        },
        BotCommand::Promote {
            thread_id,
            name,
            instructions,
            key,
        } => Call::BotPromote {
            thread_id,
            name,
            instructions,
            key,
        },
        BotCommand::Send { bot, prompt: p } => {
            return execute(
                Call::BotSend {
                    bot,
                    text: prompt_text(&p.text)?,
                    key: p.key,
                    generation: p.generation,
                    detach: Some(p.detach),
                    timeout: p.timeout,
                },
                p.json,
            )
            .await;
        }
    };
    execute(call, true).await
}

async fn list() -> anyhow::Result<Vec<NamedThread>> {
    let DirectoryReply::Bots { bots } = request(DirectoryRequest::Bots {}).await? else {
        bail!("expected a named Thread list")
    };
    Ok(bots)
}

async fn resolve(name: &str) -> anyhow::Result<NamedThread> {
    list()
        .await?
        .into_iter()
        .find(|b| b.name.eq_ignore_ascii_case(name) || b.thread_id == name)
        .context("unknown Bot, see weave bots list")
}

fn named(
    reply: DirectoryReply,
    key: &str,
    name: &str,
    existing: Option<&str>,
) -> anyhow::Result<ExitCode> {
    let DirectoryReply::Bot { key: returned, bot } = reply else {
        bail!("expected a Bot receipt")
    };
    ensure!(
        returned == key && bot.name == name && existing.is_none_or(|id| id == bot.thread_id),
        "wrong Bot receipt"
    );
    println!(
        "{}",
        json!({"threadId":bot.thread_id,"name":bot.name,"key":key})
    );
    Ok(ExitCode::SUCCESS)
}

pub(super) async fn execute(call: Call, json: bool) -> anyhow::Result<ExitCode> {
    let (thread, key, text, generation, detach, duration) = match call {
        Call::BotList {} => {
            println!("{}", json!({"bots":list().await?}));
            return Ok(ExitCode::SUCCESS);
        }
        Call::BotShow { bot } => {
            println!("{}", serde_json::to_string(&resolve(&bot).await?)?);
            return Ok(ExitCode::SUCCESS);
        }
        Call::BotCreate {
            name,
            key,
            template,
            instructions,
        } => {
            let reply = request(DirectoryRequest::CreateBot {
                template,
                name: name.clone(),
                key: key.clone(),
                instructions: instructions.unwrap_or_default(),
            })
            .await
            .with_context(|| format!("creating Bot with key {key:?}"))?;
            return named(reply, &key, &name, None);
        }
        Call::BotPromote {
            thread_id,
            name,
            instructions,
            key,
        } => {
            let reply = request(DirectoryRequest::TurnIntoBot {
                thread_id: thread_id.clone(),
                name: name.clone(),
                key: key.clone(),
                instructions: instructions.unwrap_or_default(),
            })
            .await
            .with_context(|| format!("naming Thread {thread_id} with key {key:?}"))?;
            return named(reply, &key, &name, Some(&thread_id));
        }
        Call::BotSend {
            bot,
            key,
            text,
            generation,
            detach,
            timeout,
        } => (
            Some(resolve(&bot).await?.thread_id),
            key,
            text,
            generation,
            detach,
            timeout,
        ),
        Call::ThreadRun {
            thread_id,
            key,
            text,
            generation,
            detach,
            timeout,
        } => (thread_id, key, text, generation, detach, timeout),
        _ => bail!("expected a headless run or Bot operation"),
    };
    let duration = duration
        .as_deref()
        .map(parse_timeout)
        .transpose()
        .map_err(anyhow::Error::msg)?;
    let detach = detach.unwrap_or_default();
    ensure!(!detach || duration.is_none(), "cannot wait with --detach");
    ensure!(
        !text.trim().is_empty() && !key.trim().is_empty(),
        "a prompt and key are required"
    );
    let id = if let Some(id) = thread {
        id
    } else {
        ensure!(
            generation.is_none(),
            "pin a generation with --resume THREAD_ID"
        );
        let reply = request(DirectoryRequest::Run { key: key.clone() })
            .await
            .with_context(|| format!("reserving run with --key {key:?}"))?;
        let DirectoryReply::Created {
            key: returned,
            thread_id,
        } = reply
        else {
            bail!("expected a run reservation")
        };
        ensure!(returned == key, "wrong run reservation");
        thread_id
    };
    let mut view = timeout(WAIT, View::open(id.clone()))
        .await?
        .with_context(|| format!("opening {id} for --key {key:?}"))?;
    let mut result = ResultReader::default();
    view.send(Body::Attach { after: None }).await?;
    let head = loop {
        match timeout(WAIT, view.receive()).await?? {
            Body::State { head, .. } => break head,
            Body::Entry { cursor, item } => result.record(&key, cursor.entry_id, &item),
            _ => bail!("unexpected attach response"),
        }
    };
    let action = Action::Submit {
        prompt: vec![Content::Text { text }],
    };
    let mut receipt = submit(
        &mut view,
        &head,
        generation,
        key.clone(),
        Mutation::Turn(key.clone(), action),
        |id, item| result.record(&key, id, item),
    )
    .await
    .with_context(|| format!("submitting to Thread {id} (--resume {id})"))?;
    if detach {
        if json {
            println!("{receipt}")
        } else {
            println!("{id}")
        }
        return Ok(ExitCode::SUCCESS);
    }
    if !json {
        eprintln!("Thread {id} · turn {key} · generation {}", head.generation);
    }
    let follow = result.follow(&mut view, &key, head);
    let (outcome, status) = match duration {
        Some(d) => match timeout(d, follow).await {
            Ok(r) => r,
            Err(_) => Ok((json!({"kind":"timedOut"}), Status::TimedOut)),
        },
        None => follow.await,
    }
    .with_context(|| {
        format!("lost contact after admission {receipt}, inspect the Thread before retrying")
    })?;
    result.include_alternatives();
    receipt["outcome"] = outcome;
    receipt["text"] = json!(result.text);
    if json {
        println!("{receipt}");
    } else {
        if !result.text.is_empty() {
            println!("{}", result.text);
        }
        if status != Status::Success {
            eprintln!(
                "{} · inspect with weave thread inspect {id}",
                receipt["outcome"]
            );
        }
    }
    Ok(status.into())
}

#[derive(Default)]
struct ResultReader {
    seen: u64,
    selected: bool,
    text: String,
    alternatives: Vec<(String, String)>,
    ended: Option<TurnOutcome>,
}

impl ResultReader {
    // A text client still gets the conclusion of a Visual-only answer.
    // Replace earlier revisions from this turn in their original position.
    fn include_alternatives(&mut self) {
        for (_, caption) in self.alternatives.drain(..) {
            if !caption.is_empty() && !self.text.contains(&caption) {
                if !self.text.is_empty() {
                    self.text.push_str("\n\n");
                }
                self.text.push_str(&caption);
            }
        }
    }

    fn record(&mut self, key: &str, entry: u64, item: &Item) {
        if entry <= self.seen {
            return;
        }
        self.seen = entry;
        match item {
            Item::Input { turn_id, .. } => self.selected = turn_id == key,
            Item::Assistant { text } if self.selected => self.text.push_str(text),
            Item::ToolEnded {
                turn_id,
                outcome: ToolOutcome::Succeeded,
                visual,
                media,
                content,
                ..
            } if turn_id == key => {
                if let Some(page) = visual {
                    if let Some((_, text)) = self
                        .alternatives
                        .iter_mut()
                        .find(|(id, _)| id == &page.handle)
                    {
                        text.clone_from(&page.text);
                    } else {
                        self.alternatives
                            .push((page.handle.clone(), page.text.clone()));
                    }
                } else if let Some(file) = media
                    && let Some(Content::Text { text }) = content.first()
                {
                    self.alternatives.push((file.id.clone(), text.clone()));
                }
            }
            Item::TurnEnded { turn_id, outcome } if turn_id == key => {
                self.ended = Some(outcome.clone());
                self.selected = false;
            }
            _ => {}
        }
    }

    async fn follow(
        &mut self,
        view: &mut View,
        key: &str,
        head: weave_thread_protocol::v2::Cursor,
    ) -> anyhow::Result<(serde_json::Value, Status)> {
        // A retry may have no new events (e.g. a withdrawn queued turn).
        // Request current state and deduplicate replay against entries seen
        // while waiting for admission and those already on the wire.
        self.seen = self.seen.max(head.entry_id);
        if self.ended.is_none() {
            view.send(Body::Attach {
                after: Some(head.clone()),
            })
            .await?;
        }
        loop {
            if let Some(outcome) = &self.ended {
                let status = match outcome {
                    TurnOutcome::Completed {} => Status::Success,
                    TurnOutcome::Cancelled {} => Status::Cancelled,
                    TurnOutcome::Failed { .. } | TurnOutcome::Interrupted {} => Status::TurnFailed,
                };
                return Ok((json!(outcome), status));
            }
            match view.receive().await? {
                Body::Entry { cursor, item } => {
                    ensure!(
                        cursor.generation == head.generation,
                        "Thread generation changed"
                    );
                    self.record(key, cursor.entry_id, &item);
                }
                Body::State {
                    active,
                    pending,
                    queued,
                    head: live,
                    ..
                } => {
                    ensure!(
                        live.generation == head.generation,
                        "Thread generation changed"
                    );
                    if live.entry_id < self.seen {
                        continue;
                    }
                    if active.as_deref() != Some(key)
                        && !queued
                            .iter()
                            .any(|q| matches!(q, Queued::Input { turn_id, .. } if turn_id == key))
                    {
                        return Ok((json!({"kind":"cancelled"}), Status::Cancelled));
                    }
                    if let Some(request) = pending {
                        return Ok((
                            json!({"kind":"waiting","requestId":request,"turnId":active}),
                            Status::Waiting,
                        ));
                    }
                }
                _ => bail!("unexpected Thread event"),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn visual_only_replies_use_the_last_revision_without_repeating_the_answer() {
        let mut reader = ResultReader::default();
        let page = |turn: &str, revision: u64, text: &str| Item::ToolEnded {
            turn_id: turn.into(),
            call_id: revision.to_string(),
            outcome: ToolOutcome::Succeeded,
            content: vec![],
            visual: Some(Box::new(weave_thread_protocol::v2::Visual {
                handle: "page".into(),
                revision,
                title: "Delay".into(),
                text: text.into(),
                sha256: "a".repeat(64),
                height: None,
                bytes: 10,
            })),
            media: None,
            edit: None,
        };
        reader.record("turn", 1, &page("turn", 1, "First measurement"));
        reader.record("turn", 2, &page("turn", 2, "Saved 620 ms."));
        reader.record("turn", 3, &page("other", 3, "Unrelated"));
        reader.include_alternatives();
        reader.record("turn", 4, &page("turn", 4, "Saved 620 ms."));
        reader.include_alternatives();
        assert_eq!(reader.text, "Saved 620 ms.");
    }

    #[test]
    fn a_retry_keeps_output_racing_the_receipt_exactly_once() {
        let mut reader = ResultReader::default();
        let input = |id: &str| Item::Input {
            turn_id: id.into(),
            text: "hello".into(),
            attachments: None,
        };
        let output = |text: &str| Item::Assistant { text: text.into() };
        reader.record("retry", 1, &input("retry"));
        reader.record("retry", 2, &output("before receipt"));
        reader.record("retry", 3, &output(" and after"));
        reader.record("retry", 2, &output("before receipt"));
        reader.record("retry", 3, &output(" and after"));
        reader.record("retry", 4, &input("other"));
        reader.record("retry", 5, &output("another turn"));
        assert_eq!(reader.text, "before receipt and after");
    }
}
