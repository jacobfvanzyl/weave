//! Schedules and verified events submit ordinary v2 turns. Resolve names once,
//! pin the cursor before sending, and resume using the same Pi receipt key.
//! Never deliver through a compute Host, even when a Thread has a home.
use std::collections::HashMap;
use std::collections::HashSet;
use std::time::Duration;

use agent_client_protocol::Error;
use futures::StreamExt as _;
use futures::stream::FuturesUnordered;
use serde_json::json;
use tokio::time::sleep;
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;
use weave_host_protocol::dispatcher::AddScheduleRequest;
use weave_host_protocol::dispatcher::ResolveThreadRequest;
use weave_host_protocol::dispatcher::Schedule;
use weave_host_protocol::dispatcher::ScheduledRun;
use weave_host_protocol::ingress::ConfigureConnection;
use weave_host_protocol::ingress::Report;
use weave_host_protocol::ingress::Target;
use weave_host_protocol::threads::ThreadId;
use weave_host_protocol::threads::TurnState;
use weave_thread_protocol::v2::Action;
use weave_thread_protocol::v2::Body;
use weave_thread_protocol::v2::Content;
use weave_thread_protocol::v2::Cursor;
use weave_thread_protocol::v2::DirectoryReply;
use weave_thread_protocol::v2::DirectoryRequest;
use weave_thread_protocol::v2::Frame;
use weave_thread_protocol::v2::Item;
use weave_thread_protocol::v2::Protocol;
use weave_thread_protocol::v2::Queued;
use weave_thread_protocol::v2::TurnOutcome;

use crate::Shared;
use crate::durable::Socket;
use crate::durable::read;
use crate::durable::send;
use crate::invalid;

impl Shared {
    async fn bot_thread(&self, name: &str) -> Result<ThreadId, Error> {
        let directory = self
            .directory()
            .ok_or_else(|| invalid("Configure the native Bot directory"))?;
        let wait = self.config.reach_timeout;
        let unavailable = || invalid("Native directory unavailable");
        let mut socket = directory.client(wait).await.map_err(|_| unavailable())?;
        send(&mut socket, json!(DirectoryRequest::Bots {}))
            .await
            .map_err(|_| unavailable())?;
        let DirectoryReply::Bots { bots } = timeout(wait, read(&mut socket))
            .await
            .map_err(|_| unavailable())?
            .map_err(|_| unavailable())?
        else {
            return Err(unavailable());
        };
        let _ = socket.close(None).await;
        bots.into_iter()
            .find(|bot| bot.name.eq_ignore_ascii_case(name) || bot.thread_id == name)
            .map(|bot| bot.thread_id.into())
            .ok_or_else(|| invalid("Unknown Bot. See weave bots list."))
    }

    async fn check_target(&self, thread: &ThreadId) -> Result<(), Error> {
        let owner = self.resolve_thread(route(thread.clone())).await?;
        if owner.runtime_version != 2 {
            return Err(invalid("Choose a native Thread"));
        }
        Ok(())
    }

    pub(crate) async fn trigger_schedules(&self, by: Option<&str>) -> Result<Vec<Schedule>, Error> {
        if self.directory().is_none() {
            return self.schedules(by);
        }
        let thread = match by {
            Some(by) => Some(self.bot_thread(by).await?),
            None => None,
        };
        let mut schedules = self.schedules(None)?;
        schedules.retain(|s| {
            s.bot_id.is_none()
                && thread.as_ref().is_none_or(
                    |id| matches!(&s.run, ScheduledRun::Native { thread, .. } if thread == id),
                )
        });
        Ok(schedules)
    }

    pub(crate) async fn schedule_trigger(
        &self,
        mut request: AddScheduleRequest,
    ) -> Result<Schedule, Error> {
        if request.host.is_some() && self.directory().is_some() {
            return Err(invalid(
                "Choose a native Thread with --thread or a Bot with --bot",
            ));
        }
        let mut bot = None;
        if self.directory().is_some()
            && let Some(by) = request.bot.take()
        {
            if request.thread.is_some() || request.host.is_some() {
                return Err(invalid("Choose one schedule target"));
            }
            request.thread = Some(self.bot_thread(&by).await?);
            bot = Some(by);
        }
        let mut schedule = self.new_schedule(request)?;
        if let ScheduledRun::Native {
            thread, bot: name, ..
        } = &mut schedule.run
        {
            self.check_target(thread).await?;
            *name = bot;
        }
        self.save_schedule(schedule)
    }

    pub(crate) async fn configure_trigger(
        &self,
        mut request: ConfigureConnection,
    ) -> Result<Report, Error> {
        if let ConfigureConnection::Subscribe { rule, .. } = &mut request {
            if self.directory().is_some()
                && matches!(rule.destination, Target::Run { .. } | Target::Thread { .. })
            {
                return Err(invalid("Choose a native Thread, a Bot or the inbox"));
            }
            if self.directory().is_some()
                && let Target::Bot { bot } = &rule.destination
            {
                rule.destination = Target::Native {
                    thread: self.bot_thread(bot).await?,
                };
            }
            if let Target::Native { thread } = &rule.destination {
                self.check_target(thread).await?;
            }
        }
        self.configure_connection(request)
    }
}

fn route(thread_id: ThreadId) -> ResolveThreadRequest {
    ResolveThreadRequest {
        thread_id,
        host_id: None,
    }
}

pub(crate) struct Job {
    pub id: String,
    pub thread: String,
    pub key: String,
    pub text: String,
    pub after: Option<Cursor>,
    pub accepted: bool,
    pub occurrence: Option<String>,
}

// One outstanding admission per Thread preserves outbox order. A turn waiting
// for approval does not block later submissions or unrelated Threads.
pub(crate) async fn run(shared: &Shared) {
    if !shared.durable.iter().any(|g| g.runtime_version == 2) {
        return;
    }
    let mut running = HashMap::<String, CancellationToken>::new();
    let mut delays = HashMap::<String, u64>::new();
    let mut tasks = FuturesUnordered::new();
    loop {
        let rows = shared.store.native_jobs();
        let retry = rows.is_err();
        match rows {
            Err(why) => tracing::warn!(%why, "reading native deliveries failed"),
            Ok(jobs) => {
                // Dropping a schedule releases its watcher. It never cancels the turn.
                let live: HashSet<_> = jobs.iter().map(|job| &job.id).collect();
                for (id, stop) in &running {
                    if !live.contains(id) {
                        stop.cancel();
                    }
                }
                delays.retain(|id, _| live.contains(id));
                let mut pending = HashSet::new();
                for job in jobs {
                    if !job.accepted && !pending.insert(job.thread.clone()) {
                        continue;
                    }
                    if running.contains_key(&job.id) {
                        continue;
                    }
                    let stop = CancellationToken::new();
                    running.insert(job.id.clone(), stop.clone());
                    let delay = *delays
                        .entry(job.id.clone())
                        .and_modify(|s| *s = (*s * 2).min(60))
                        .or_insert(1);
                    tasks.push(async move {
                        stop.run_until_cancelled(async {
                            if let Err(why) = deliver(shared, &job).await {
                                tracing::warn!(delivery = %job.id, %why, delay, "retrying native delivery");
                                sleep(Duration::from_secs(delay)).await;
                            }
                        }).await;
                        job.id
                    });
                }
            }
        }
        tokio::select! {
            () = shared.stop.cancelled() => return,
            () = shared.native_changed.notified() => {},
            Some(id) = tasks.next(), if !tasks.is_empty() => { running.remove(&id); },
            () = sleep(Duration::from_secs(5)), if retry => {},
        }
    }
}

impl Job {
    async fn write(&self, socket: &mut Socket, body: Body) -> Result<(), String> {
        let frame = Frame {
            protocol: Protocol::V2,
            thread_id: self.thread.clone(),
            body,
        };
        send(socket, json!(frame)).await.map_err(str::to_owned)
    }

    async fn next(&self, socket: &mut Socket) -> Result<Body, String> {
        let frame: Frame = read(socket).await?;
        if frame.thread_id != self.thread {
            return Err("wrong Thread".into());
        }
        Ok(frame.body)
    }

    fn fail(&self, shared: &Shared, why: &str) -> Result<(), String> {
        if self.accepted
            && let Some(id) = &self.occurrence
        {
            shared
                .store
                .finish(id, TurnState::Interrupted, Some(why.into()), false)
        } else {
            shared.store.failed(&self.id, why)
        }
    }
}

async fn deliver(shared: &Shared, job: &Job) -> Result<(), String> {
    let (owner, socket) = shared
        .route_thread(route(job.thread.clone().into()))
        .await
        .map_err(|_| "native Thread unavailable")?;
    let Some(mut socket) = socket.filter(|_| owner.runtime_version == 2) else {
        return job.fail(shared, "No native authority");
    };
    job.write(
        &mut socket,
        Body::Attach {
            after: job.after.clone(),
        },
    )
    .await?;
    let mut accepted = job.accepted;
    let mut sent = false;
    let mut ended = None;
    loop {
        let frame = if accepted {
            job.next(&mut socket).await?
        } else {
            timeout(Duration::from_secs(20), job.next(&mut socket))
                .await
                .map_err(|_| "native admission timeout")??
        };
        match frame {
            Body::ResetRequired { .. } => {
                return job.fail(shared, "Thread history changed during delivery");
            }
            Body::State { head, closed, .. } if !sent && !accepted => {
                if job.after.is_none() {
                    if closed {
                        return job.fail(shared, "Thread closed");
                    }
                    shared.store.pin_native(&job.id, &head)?;
                }
                let command = Body::Command {
                    generation: head.generation,
                    key: job.key.clone(),
                    turn_id: job.key.clone(),
                    action: Action::Submit {
                        prompt: vec![Content::Text {
                            text: job.text.clone(),
                        }],
                    },
                };
                if serde_json::to_vec(&command)
                    .map_err(|_| "invalid command")?
                    .len()
                    > 127 * 1024
                {
                    return job.fail(shared, "Trigger prompt too large");
                }
                let now = shared.config.clock.now();
                if !shared.store.begin_delivery(&job.id, now)? {
                    return shared.store.expire_hooks(now);
                }
                job.write(&mut socket, command).await?;
                sent = true;
            }
            Body::Accepted { key } if sent && key == job.key => {
                shared
                    .store
                    .delivered(&job.id, &json!({"threadId":job.thread,"turnId":key}))?;
                accepted = true;
                if job.occurrence.is_some() {
                    shared.native_changed.notify_one();
                }
                // A duplicate receipt need not cause a new state broadcast.
                if job.after.is_some() && job.occurrence.is_some() && ended.is_none() {
                    job.write(
                        &mut socket,
                        Body::Attach {
                            after: job.after.clone(),
                        },
                    )
                    .await?;
                }
            }
            Body::Rejected { key, reason } if sent && key == job.key => {
                return job.fail(shared, &format!("Native submission refused ({reason:?})"));
            }
            Body::Entry {
                item: Item::TurnEnded { turn_id, outcome },
                ..
            } if turn_id == job.key => ended = Some(outcome),
            Body::State { active, queued, .. }
                if accepted
                    && active.as_ref() != Some(&job.key)
                    && !queued.iter().any(
                        |q| matches!(q, Queued::Input { turn_id, .. } if turn_id == &job.key),
                    ) =>
            {
                // Pi can withdraw a queued input before it has a transcript.
                ended = Some(TurnOutcome::Cancelled {});
            }
            _ => {}
        }
        if accepted {
            let Some(id) = &job.occurrence else {
                return Ok(());
            };
            if let Some(outcome) = ended {
                let (state, why) = match outcome {
                    TurnOutcome::Completed {} => (TurnState::Ended, None),
                    TurnOutcome::Cancelled {} => (TurnState::Cancelled, None),
                    TurnOutcome::Interrupted {} => (TurnState::Interrupted, None),
                    TurnOutcome::Failed { message } => (TurnState::Failed, Some(message)),
                };
                return shared.store.finish(id, state, why, false);
            }
        }
    }
}
