//! One prompt turn: the script its first word selects. Every update it sends is also
//! recorded in the session's history for `session/load` to replay.

use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::AtomicU64;
use std::sync::atomic::Ordering;
use std::time::Duration;

use agent_client_protocol::Client;
use agent_client_protocol::Error;
use agent_client_protocol::UntypedMessage;
use agent_client_protocol::schema::MaybeUndefined;
use agent_client_protocol::v1::ConnectionTo;
use agent_client_protocol::v1::schema::BooleanPropertySchema;
use agent_client_protocol::v1::schema::ClientCapabilities;
use agent_client_protocol::v1::schema::CompactionStatus;
use agent_client_protocol::v1::schema::CompactionSummaryChunk;
use agent_client_protocol::v1::schema::CompactionUpdate;
use agent_client_protocol::v1::schema::CompleteElicitationNotification;
use agent_client_protocol::v1::schema::ConfigOptionUpdate;
use agent_client_protocol::v1::schema::ContentBlock;
use agent_client_protocol::v1::schema::ContentChunk;
use agent_client_protocol::v1::schema::CreateElicitationRequest;
use agent_client_protocol::v1::schema::CreateTerminalRequest;
use agent_client_protocol::v1::schema::CurrentModeUpdate;
use agent_client_protocol::v1::schema::Diff;
use agent_client_protocol::v1::schema::ElicitationAction;
use agent_client_protocol::v1::schema::ElicitationContentValue;
use agent_client_protocol::v1::schema::ElicitationFormMode;
use agent_client_protocol::v1::schema::ElicitationSchema;
use agent_client_protocol::v1::schema::ElicitationSessionScope;
use agent_client_protocol::v1::schema::ElicitationUrlMode;
use agent_client_protocol::v1::schema::EnumOption;
use agent_client_protocol::v1::schema::ErrorCode;
use agent_client_protocol::v1::schema::IdleStateUpdate;
use agent_client_protocol::v1::schema::IdleStopReason;
use agent_client_protocol::v1::schema::IntegerPropertySchema;
use agent_client_protocol::v1::schema::KillTerminalRequest;
use agent_client_protocol::v1::schema::McpServer;
use agent_client_protocol::v1::schema::MultiSelectPropertySchema;
use agent_client_protocol::v1::schema::Notice;
use agent_client_protocol::v1::schema::NoticeSeverity;
use agent_client_protocol::v1::schema::PermissionOption;
use agent_client_protocol::v1::schema::PermissionOptionKind;
use agent_client_protocol::v1::schema::Plan;
use agent_client_protocol::v1::schema::PlanEntry;
use agent_client_protocol::v1::schema::PlanEntryPriority;
use agent_client_protocol::v1::schema::PlanEntryStatus;
use agent_client_protocol::v1::schema::PromptRequest;
use agent_client_protocol::v1::schema::PromptResponse;
use agent_client_protocol::v1::schema::ReadTextFileRequest;
use agent_client_protocol::v1::schema::ReleaseTerminalRequest;
use agent_client_protocol::v1::schema::RequestPermissionOutcome;
use agent_client_protocol::v1::schema::RequestPermissionRequest;
use agent_client_protocol::v1::schema::RunningStateUpdate;
use agent_client_protocol::v1::schema::SessionCancelCapabilities;
use agent_client_protocol::v1::schema::SessionId;
use agent_client_protocol::v1::schema::SessionInfoUpdate;
use agent_client_protocol::v1::schema::SessionMessage;
use agent_client_protocol::v1::schema::SessionNotification;
use agent_client_protocol::v1::schema::SessionUpdate;
use agent_client_protocol::v1::schema::StateUpdate;
use agent_client_protocol::v1::schema::StopReason;
use agent_client_protocol::v1::schema::StringPropertySchema;
use agent_client_protocol::v1::schema::SubagentSessionCapabilities;
use agent_client_protocol::v1::schema::SubagentUpdate;
use agent_client_protocol::v1::schema::Terminal;
use agent_client_protocol::v1::schema::TerminalOutputRequest;
use agent_client_protocol::v1::schema::ToolCall;
use agent_client_protocol::v1::schema::ToolCallContent;
use agent_client_protocol::v1::schema::ToolCallLocation;
use agent_client_protocol::v1::schema::ToolCallStatus;
use agent_client_protocol::v1::schema::ToolCallUpdate;
use agent_client_protocol::v1::schema::ToolCallUpdateFields;
use agent_client_protocol::v1::schema::ToolKind;
use agent_client_protocol::v1::schema::UsageUpdate;
use agent_client_protocol::v1::schema::WaitForTerminalExitRequest;
use agent_client_protocol::v1::schema::WriteTextFileRequest;

use crate::lock;
use crate::questions::question_forms;
use crate::state::Cancellation;
use crate::state::State;
use crate::state::now;
use crate::state::supports_compaction;
use crate::state::supports_notices;
use crate::state::supports_subagents;
use crate::steering::Steering;

static TOOL_CALLS: AtomicU64 = AtomicU64::new(1);

/// A prompt's text blocks, joined.
pub(crate) fn prompt_text(prompt: &[ContentBlock]) -> String {
    prompt
        .iter()
        .filter_map(|block| match block {
            ContentBlock::Text(text) => Some(text.text.as_str()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join(" ")
        .trim()
        .to_owned()
}

fn next_tool_call_id() -> String {
    format!("call-{}", TOOL_CALLS.fetch_add(1, Ordering::Relaxed))
}

pub(crate) struct Turn {
    pub session_id: SessionId,
    pub client: ClientCapabilities,
    pub cancel: Arc<Cancellation>,
    pub steering: Arc<Steering>,
    pub mcp_servers: Vec<McpServer>,
    pub state: Arc<Mutex<State>>,
}

impl Turn {
    pub async fn run(
        self,
        cx: &ConnectionTo<Client>,
        request: PromptRequest,
    ) -> Result<PromptResponse, Error> {
        let text = prompt_text(&request.prompt);
        self.record(SessionUpdate::UserMessageChunk(ContentChunk::new(
            ContentBlock::from(text.clone()),
        )));
        self.name_session(cx, &text)?;

        let (command, rest) = text.split_once(char::is_whitespace).unwrap_or((&text, ""));
        let rest = rest.trim();
        // Advertised commands arrive as `/name …`; bare names work too.
        let command = command.strip_prefix('/').unwrap_or(command);
        let mut stop = None;
        match command {
            "read" => self.read(cx, rest).await?,
            "write" => self.write(cx, rest).await?,
            "run" => self.run_command(cx, rest, None, None).await?,
            "run-limited" => {
                let (limit, command) = rest.split_once(' ').unwrap_or(("0", ""));
                self.run_command(cx, command, limit.parse().ok(), None)
                    .await?;
            }
            "kill-after" => {
                let (delay, command) = rest.split_once(' ').unwrap_or(("0", ""));
                let delay = delay.parse().map(Duration::from_millis).ok();
                self.run_command(cx, command, None, delay).await?;
            }
            "plan" => self.plan(cx).await?,
            "slow" => self.slow(cx, rest.parse().unwrap_or(20)).await?,
            "markdown" => self.markdown(cx).await?,
            "ask" => self.ask(cx).await?,
            "questions" => self.questions(cx, rest).await?,
            "connect" => self.connect(cx).await?,
            "mcp" => self.list_mcp_servers(cx).await?,
            "tool" => self.call_tool(cx, rest).await?,
            "tools" => self.list_tools(cx, rest).await?,
            "mcp-legacy" => self.mcp_legacy(cx).await?,
            "think" => self.think(cx).await?,
            "work" => self.work(cx, rest == "fail").await?,
            "narrate" => self.narrate(cx, rest == "fail").await?,
            "compact" => self.compact(cx).await?,
            "notice" => self.notice(cx).await?,
            "delegate" => self.delegate(cx).await?,
            "delegate-legacy" => self.delegate_legacy(cx).await?,
            "switch-mode" => self.switch_mode(cx).await?,
            "withdraw" => self.withdraw(cx).await?,
            "extension" => self.extension(cx).await?,
            "stop" => {
                stop = Some(match rest {
                    "refusal" => StopReason::Refusal,
                    "max-tokens" => StopReason::MaxTokens,
                    "max-turn-requests" => StopReason::MaxTurnRequests,
                    _ => StopReason::EndTurn,
                });
            }
            "fail" => return Err(Error::internal_error().data("the turn failed, as asked")),
            _ => {
                let attachments = describe_attachments(&request.prompt);
                self.say(cx, &format!("You said: {text}{attachments}"))
                    .await?;
            }
        }
        // Messages steered into the turn are answered before it ends, as the adapters do.
        while let Some(steered) = self.steering.next_or_finish() {
            if !self.cancel.is_cancelled() {
                self.record(SessionUpdate::UserMessageChunk(ContentChunk::new(
                    ContentBlock::from(steered.clone()),
                )));
                self.say(cx, &format!("You steered: {steered}")).await?;
            }
        }

        self.report_usage(cx)?;
        let mut state = lock(&self.state);
        state.persist();
        let stop_reason = if self.cancel.is_cancelled() {
            StopReason::Cancelled
        } else {
            stop.unwrap_or(StopReason::EndTurn)
        };
        Ok(PromptResponse::new(stop_reason))
    }

    /// Append to the session's replayable history.
    fn record(&self, update: SessionUpdate) {
        let mut state = lock(&self.state);
        if let Some(session) = state.stored_mut(&self.session_id) {
            session.history.push(update);
            session.updated_at = now();
        }
    }

    /// Title an untitled session after its first prompt, as agents typically do.
    fn name_session(&self, cx: &ConnectionTo<Client>, prompt: &str) -> Result<(), Error> {
        let title: String = prompt.chars().take(40).collect();
        let named = {
            let mut state = lock(&self.state);
            match state.stored_mut(&self.session_id) {
                Some(session) if session.title.is_none() => {
                    session.title = Some(title.clone());
                    true
                }
                _ => false,
            }
        };
        if named {
            let info = SessionInfoUpdate::new().title(title).updated_at(now());
            notify(cx, &self.session_id, SessionUpdate::SessionInfoUpdate(info))?;
        }
        Ok(())
    }

    fn update(&self, cx: &ConnectionTo<Client>, update: SessionUpdate) -> Result<(), Error> {
        self.record(update.clone());
        notify(cx, &self.session_id, update)
    }

    /// Stream `text` as a message, a few words per chunk.
    async fn say(&self, cx: &ConnectionTo<Client>, text: &str) -> Result<(), Error> {
        let words: Vec<&str> = text.split_inclusive(' ').collect();
        for chunk in words.chunks(3) {
            let chunk = ContentChunk::new(ContentBlock::from(chunk.concat()));
            self.update(cx, SessionUpdate::AgentMessageChunk(chunk))?;
        }
        Ok(())
    }

    fn finish_tool(
        &self,
        cx: &ConnectionTo<Client>,
        id: &str,
        fields: ToolCallUpdateFields,
    ) -> Result<(), Error> {
        self.update(
            cx,
            SessionUpdate::ToolCallUpdate(ToolCallUpdate::new(id.to_owned(), fields)),
        )
    }

    async fn read(&self, cx: &ConnectionTo<Client>, path: &str) -> Result<(), Error> {
        if !self.client.fs.read_text_file {
            return self
                .say(cx, "The client does not offer fs/read_text_file.")
                .await;
        }
        let id = next_tool_call_id();
        self.update(
            cx,
            SessionUpdate::ToolCall(
                ToolCall::new(id.clone(), format!("Read {path}"))
                    .kind(ToolKind::Read)
                    .status(ToolCallStatus::InProgress)
                    .locations(vec![ToolCallLocation::new(path)]),
            ),
        )?;
        let request = ReadTextFileRequest::new(self.session_id.clone(), path);
        match cx.send_request(request).block_task().await {
            Ok(response) => {
                let lines = response.content.lines().count();
                self.finish_tool(
                    cx,
                    &id,
                    ToolCallUpdateFields::new()
                        .status(ToolCallStatus::Completed)
                        .content(vec![ContentBlock::from(response.content).into()]),
                )?;
                self.say(cx, &format!("Read {lines} lines from {path}."))
                    .await
            }
            Err(error) => {
                self.finish_tool(
                    cx,
                    &id,
                    ToolCallUpdateFields::new().status(ToolCallStatus::Failed),
                )?;
                self.say(cx, &format!("Reading failed: {error}")).await
            }
        }
    }

    async fn write(&self, cx: &ConnectionTo<Client>, args: &str) -> Result<(), Error> {
        if !self.client.fs.write_text_file {
            return self
                .say(cx, "The client does not offer fs/write_text_file.")
                .await;
        }
        let (path, content) = args.split_once(' ').unwrap_or((args, ""));
        let content = format!("{content}\n");
        let id = next_tool_call_id();
        let title = format!("Write {path}");
        self.update(
            cx,
            SessionUpdate::ToolCall(
                ToolCall::new(id.clone(), title.clone())
                    .kind(ToolKind::Edit)
                    .status(ToolCallStatus::Pending)
                    .locations(vec![ToolCallLocation::new(path)]),
            ),
        )?;
        let permission = RequestPermissionRequest::new(
            self.session_id.clone(),
            ToolCallUpdate::new(id.clone(), ToolCallUpdateFields::new().title(title)),
            vec![
                PermissionOption::new("allow", "Allow", PermissionOptionKind::AllowOnce),
                PermissionOption::new("reject", "Reject", PermissionOptionKind::RejectOnce),
            ],
        );
        let allowed = match cx.send_request(permission).block_task().await?.outcome {
            RequestPermissionOutcome::Selected(selected) => {
                selected.option_id.to_string() == "allow"
            }
            _ => false,
        };
        if !allowed {
            self.finish_tool(
                cx,
                &id,
                ToolCallUpdateFields::new().status(ToolCallStatus::Failed),
            )?;
            if !self.cancel.is_cancelled() {
                self.say(cx, "Permission was not granted.").await?;
            }
            return Ok(());
        }

        let old_text = if self.client.fs.read_text_file {
            let read = ReadTextFileRequest::new(self.session_id.clone(), path);
            cx.send_request(read)
                .block_task()
                .await
                .ok()
                .map(|response| response.content)
        } else {
            None
        };
        let write = WriteTextFileRequest::new(self.session_id.clone(), path, content.clone());
        match cx.send_request(write).block_task().await {
            Ok(_) => {
                let diff = Diff::new(path, content).old_text(old_text);
                self.finish_tool(
                    cx,
                    &id,
                    ToolCallUpdateFields::new()
                        .status(ToolCallStatus::Completed)
                        .content(vec![ToolCallContent::Diff(diff)]),
                )?;
                self.say(cx, &format!("Wrote {path}.")).await
            }
            Err(error) => {
                self.finish_tool(
                    cx,
                    &id,
                    ToolCallUpdateFields::new().status(ToolCallStatus::Failed),
                )?;
                self.say(cx, &format!("Writing failed: {error}")).await
            }
        }
    }

    async fn run_command(
        &self,
        cx: &ConnectionTo<Client>,
        command: &str,
        output_byte_limit: Option<u64>,
        kill_after: Option<Duration>,
    ) -> Result<(), Error> {
        if !self.client.terminal {
            return self.say(cx, "The client does not offer terminals.").await;
        }
        let create = CreateTerminalRequest::new(self.session_id.clone(), command)
            .output_byte_limit(output_byte_limit);
        let terminal_id = cx.send_request(create).block_task().await?.terminal_id;
        let id = next_tool_call_id();
        self.update(
            cx,
            SessionUpdate::ToolCall(
                ToolCall::new(id.clone(), format!("Run {command}"))
                    .kind(ToolKind::Execute)
                    .status(ToolCallStatus::InProgress)
                    .content(vec![ToolCallContent::Terminal(Terminal::new(
                        terminal_id.clone(),
                    ))]),
            ),
        )?;

        let deadline = kill_after.unwrap_or(Duration::MAX);
        let wait = cx
            .send_request(WaitForTerminalExitRequest::new(
                self.session_id.clone(),
                terminal_id.clone(),
            ))
            .block_task();
        let notified = self.cancel.notify.notified();
        let status = tokio::select! {
            status = wait => Some(status?.exit_status),
            () = tokio::time::sleep(deadline) => None,
            () = notified => None,
        };
        if status.is_none() {
            let kill = KillTerminalRequest::new(self.session_id.clone(), terminal_id.clone());
            cx.send_request(kill).block_task().await?;
        }
        let output = cx
            .send_request(TerminalOutputRequest::new(
                self.session_id.clone(),
                terminal_id.clone(),
            ))
            .block_task()
            .await?;
        let status = match status.or(output.exit_status.clone()) {
            Some(status) => status,
            None => {
                let wait =
                    WaitForTerminalExitRequest::new(self.session_id.clone(), terminal_id.clone());
                cx.send_request(wait).block_task().await?.exit_status
            }
        };
        cx.send_request(ReleaseTerminalRequest::new(
            self.session_id.clone(),
            terminal_id,
        ))
        .block_task()
        .await?;

        let succeeded = status.exit_code == Some(0);
        let tool_status = if succeeded {
            ToolCallStatus::Completed
        } else {
            ToolCallStatus::Failed
        };
        // A replay has no live terminal to show, so its history carries the output as text,
        // recorded ahead of the final status so it is in place when the call completes.
        let transcript = ContentBlock::from(output.output.clone());
        self.record(SessionUpdate::ToolCallUpdate(ToolCallUpdate::new(
            id.clone(),
            ToolCallUpdateFields::new().content(vec![transcript.into()]),
        )));
        self.finish_tool(cx, &id, ToolCallUpdateFields::new().status(tool_status))?;
        if self.cancel.is_cancelled() {
            return Ok(());
        }
        let ending = match (status.exit_code, &status.signal) {
            (Some(code), _) => format!("exited with code {code}"),
            (None, Some(signal)) => format!("was stopped by {signal}"),
            (None, None) => "ended".to_owned(),
        };
        let truncated = if output.truncated { " (truncated)" } else { "" };
        let bytes = output.output.len();
        self.say(
            cx,
            &format!("The command {ending} after {bytes} bytes of output{truncated}."),
        )
        .await
    }

    async fn plan(&self, cx: &ConnectionTo<Client>) -> Result<(), Error> {
        let steps = ["Inspect the code", "Make the change", "Verify it"];
        for done in 0..=steps.len() {
            let entries = steps
                .iter()
                .enumerate()
                .map(|(index, step)| {
                    let status = match index.cmp(&done) {
                        std::cmp::Ordering::Less => PlanEntryStatus::Completed,
                        std::cmp::Ordering::Equal => PlanEntryStatus::InProgress,
                        std::cmp::Ordering::Greater => PlanEntryStatus::Pending,
                    };
                    PlanEntry::new(*step, PlanEntryPriority::Medium, status)
                })
                .collect();
            self.update(cx, SessionUpdate::Plan(Plan::new(entries)))?;
            if self.cancel.sleep(Duration::from_millis(150)).await {
                return Ok(());
            }
        }
        self.say(cx, "All steps are done.").await
    }

    async fn slow(&self, cx: &ConnectionTo<Client>, chunks: u32) -> Result<(), Error> {
        for chunk in 1..=chunks {
            // A steered message takes over from the chunks left.
            if self.cancel.is_cancelled() || self.steering.waiting() {
                return Ok(());
            }
            let text = ContentBlock::from(format!("Chunk {chunk} of {chunks}.\n"));
            self.update(
                cx,
                SessionUpdate::AgentMessageChunk(ContentChunk::new(text)),
            )?;
            if self.cancel.sleep(Duration::from_millis(200)).await {
                return Ok(());
            }
        }
        Ok(())
    }

    /// [`crate::MARKDOWN`], a few words per chunk and a little apart, so clients see its blocks
    /// arrive half-written.
    async fn markdown(&self, cx: &ConnectionTo<Client>) -> Result<(), Error> {
        let words: Vec<&str> = crate::MARKDOWN.split_inclusive(' ').collect();
        for chunk in words.chunks(3) {
            let chunk = ContentChunk::new(ContentBlock::from(chunk.concat()));
            self.update(cx, SessionUpdate::AgentMessageChunk(chunk))?;
            if self.cancel.sleep(Duration::from_millis(15)).await {
                return Ok(());
            }
        }
        Ok(())
    }

    /// Form elicitation covering every supported field type.
    async fn ask(&self, cx: &ConnectionTo<Client>) -> Result<(), Error> {
        let supported = self
            .client
            .elicitation
            .as_ref()
            .is_some_and(|elicitation| elicitation.form.is_some());
        if !supported {
            return self
                .say(cx, "The client does not offer form elicitation.")
                .await;
        }
        let colors = ["red", "green", "blue"]
            .map(|color| EnumOption::new(color, capitalize(color)))
            .to_vec();
        let toppings = ["cheese", "olives", "basil"]
            .map(|topping| EnumOption::new(topping, capitalize(topping)))
            .to_vec();
        let schema = ElicitationSchema::new()
            .title("About you")
            .property(
                "name",
                StringPropertySchema::new().title("Name").min_length(1),
                true,
            )
            .property(
                "age",
                IntegerPropertySchema::new()
                    .title("Age")
                    .minimum(0)
                    .maximum(150),
                false,
            )
            .property(
                "color",
                StringPropertySchema::new()
                    .title("Favorite color")
                    .one_of(colors),
                false,
            )
            .property(
                "subscribe",
                BooleanPropertySchema::new()
                    .title("Subscribe")
                    .default_value(true),
                false,
            )
            .property(
                "toppings",
                MultiSelectPropertySchema::titled(toppings).title("Toppings"),
                false,
            );
        let request = CreateElicitationRequest::new(
            ElicitationFormMode::new(
                ElicitationSessionScope::new(self.session_id.clone()),
                schema,
            ),
            "Tell me a little about yourself.",
        );
        match cx.send_request(request).block_task().await?.action {
            ElicitationAction::Accept(accepted) => {
                let content = accepted.content.unwrap_or_default();
                let summary = content
                    .iter()
                    .map(|(name, value)| format!("{name}={}", describe(value)))
                    .collect::<Vec<_>>()
                    .join(", ");
                self.say(cx, &format!("Thanks! You told me: {summary}."))
                    .await
            }
            ElicitationAction::Decline => self.say(cx, "You declined to answer.").await,
            _ => self.say(cx, "You dismissed the question.").await,
        }
    }

    /// The questions agents ask through forms, in their adapters' shapes ([`question_forms`]).
    /// `claude` or `codex` asks only that one.
    async fn questions(&self, cx: &ConnectionTo<Client>, which: &str) -> Result<(), Error> {
        let supported = self
            .client
            .elicitation
            .as_ref()
            .is_some_and(|elicitation| elicitation.form.is_some());
        if !supported {
            return self
                .say(cx, "The client does not offer form elicitation.")
                .await;
        }
        let mut replies = Vec::new();
        for form in question_forms() {
            if !which.is_empty() && which != form.name {
                continue;
            }
            let adapter = form.adapter;
            let request = CreateElicitationRequest::new(
                ElicitationFormMode::new(
                    ElicitationSessionScope::new(self.session_id.clone()),
                    form.schema,
                ),
                form.message,
            );
            let reply = match cx.send_request(request).block_task().await?.action {
                ElicitationAction::Accept(accepted) => {
                    let content = accepted.content.unwrap_or_default();
                    let answers = content
                        .iter()
                        .map(|(name, value)| format!("{name}={}", describe(value)))
                        .collect::<Vec<_>>()
                        .join(", ");
                    format!("{adapter}'s questions: {answers}.")
                }
                ElicitationAction::Decline => format!("You declined {adapter}'s questions."),
                _ => format!("You dismissed {adapter}'s questions."),
            };
            replies.push(reply);
        }
        if replies.is_empty() {
            return self
                .say(
                    cx,
                    "Ask `questions`, `questions claude` or `questions codex`.",
                )
                .await;
        }
        self.say(cx, &replies.join(" ")).await
    }

    /// URL elicitation, completed out of band a moment after the user consents.
    async fn connect(&self, cx: &ConnectionTo<Client>) -> Result<(), Error> {
        let supported = self
            .client
            .elicitation
            .as_ref()
            .is_some_and(|elicitation| elicitation.url.is_some());
        if !supported {
            return self
                .say(cx, "The client does not offer URL elicitation.")
                .await;
        }
        let elicitation_id = format!("connect-{}", next_tool_call_id());
        let request = CreateElicitationRequest::new(
            ElicitationUrlMode::new(
                ElicitationSessionScope::new(self.session_id.clone()),
                elicitation_id.clone(),
                "https://example.com/oauth/authorize?client=weave-fake-agent",
            ),
            "Connect your Example account.",
        );
        match cx.send_request(request).block_task().await?.action {
            ElicitationAction::Accept(_) => {
                self.say(cx, "Waiting for you to finish connecting… ")
                    .await?;
                if self.cancel.sleep(Duration::from_millis(800)).await {
                    return Ok(());
                }
                cx.send_notification(CompleteElicitationNotification::new(elicitation_id))?;
                self.say(cx, "Connected.").await
            }
            ElicitationAction::Decline => self.say(cx, "You declined to connect.").await,
            _ => self.say(cx, "You dismissed the connection request.").await,
        }
    }

    /// Context usage, as agents report after each turn: one token per four characters of history.
    fn report_usage(&self, cx: &ConnectionTo<Client>) -> Result<(), Error> {
        let used = {
            let state = lock(&self.state);
            state
                .stored(&self.session_id)
                .and_then(|session| serde_json::to_string(&session.history).ok())
                .map_or(0, |history| history.len() as u64 / 4)
        };
        notify(
            cx,
            &self.session_id,
            SessionUpdate::UsageUpdate(UsageUpdate::new(used, 200_000)),
        )
    }

    /// Reasoning first, then the answer.
    async fn think(&self, cx: &ConnectionTo<Client>) -> Result<(), Error> {
        for thought in [
            "The user wants to see reasoning. ",
            "I'll think briefly, then answer.\n",
        ] {
            let chunk = ContentChunk::new(ContentBlock::from(thought));
            self.update(cx, SessionUpdate::AgentThoughtChunk(chunk))?;
        }
        self.say(cx, "Done thinking.").await
    }

    /// A run of work as agents do it: thinking, then tool calls one after another, each taking a
    /// moment (a read, a search, the tests, an edit and the tests again, failing the first time
    /// when it `fails`), and an answer.
    async fn work(&self, cx: &ConnectionTo<Client>, fails: bool) -> Result<(), Error> {
        let thought = "**Looking around**\n\nI'll read the parser, find its fixtures, then test.\n";
        let chunk = ContentChunk::new(ContentBlock::from(thought));
        self.update(cx, SessionUpdate::AgentThoughtChunk(chunk))?;
        let path = "src/parser.rs";
        let read = ToolCall::new(next_tool_call_id(), format!("Read {path}"))
            .kind(ToolKind::Read)
            .locations(vec![ToolCallLocation::new(path)]);
        let old = "const FIXTURES: &str = \"fixtures\";\n";
        if self.step(cx, read, ToolCallStatus::Completed, old).await? {
            return Ok(());
        }
        let search = ToolCall::new(next_tool_call_id(), "Search fixtures/").kind(ToolKind::Search);
        let found = format!("{path}:1");
        if self
            .step(cx, search, ToolCallStatus::Completed, found)
            .await?
        {
            return Ok(());
        }
        let test = || {
            ToolCall::new(next_tool_call_id(), "cargo test -p parser")
                .kind(ToolKind::Execute)
                .raw_input(serde_json::json!({ "command": "cargo test -p parser" }))
        };
        let (status, output) = if fails {
            (ToolCallStatus::Failed, "test parser::empty ... FAILED")
        } else {
            (ToolCallStatus::Completed, "test result: ok")
        };
        if self.step(cx, test(), status, output).await? {
            return Ok(());
        }
        let diff = Diff::new(path, "const FIXTURES: &str = \"tests/fixtures\";\n")
            .old_text(old.to_owned());
        let edit = ToolCall::new(next_tool_call_id(), format!("Edit {path}")).kind(ToolKind::Edit);
        let edited = ToolCallContent::Diff(diff);
        if self
            .step(cx, edit, ToolCallStatus::Completed, edited)
            .await?
        {
            return Ok(());
        }
        let passed = "test result: ok";
        if self
            .step(cx, test(), ToolCallStatus::Completed, passed)
            .await?
        {
            return Ok(());
        }
        self.say(cx, "Done: the tests read their fixtures from the old path.")
            .await
    }

    /// A turn told as it goes, as agents narrate theirs: a line of commentary, two tool calls,
    /// another line, two more tool calls, then an answer, a moment apart. A message steered into
    /// it is taken before the next step and followed up with a tool call of its own, and the work
    /// goes on after it. With `fails`, the prompt fails once the work is done, unanswered.
    async fn narrate(&self, cx: &ConnectionTo<Client>, fails: bool) -> Result<(), Error> {
        let path = "src/parser.rs";
        let old = "const FIXTURES: &str = \"fixtures\";\n";
        let test = || {
            ToolCall::new(next_tool_call_id(), "cargo test -p parser")
                .kind(ToolKind::Execute)
                .raw_input(serde_json::json!({ "command": "cargo test -p parser" }))
        };
        let beats = [
            Beat::Say("I'll read the parser and find where it loads its fixtures."),
            Beat::call(
                ToolCall::new(next_tool_call_id(), format!("Read {path}"))
                    .kind(ToolKind::Read)
                    .locations(vec![ToolCallLocation::new(path)]),
                old,
            ),
            Beat::call(
                ToolCall::new(next_tool_call_id(), "Search fixtures/").kind(ToolKind::Search),
                format!("{path}:1"),
            ),
            Beat::Say(
                "It reads them from the old path. I'll point it at tests/fixtures and run the tests.",
            ),
            Beat::call(
                ToolCall::new(next_tool_call_id(), format!("Edit {path}")).kind(ToolKind::Edit),
                ToolCallContent::Diff(
                    Diff::new(path, "const FIXTURES: &str = \"tests/fixtures\";\n")
                        .old_text(old.to_owned()),
                ),
            ),
            Beat::call(test(), "test result: ok"),
        ];
        let mut steered = Vec::new();
        for (index, beat) in beats.into_iter().enumerate() {
            if index > 0 && self.cancel.sleep(Duration::from_millis(300)).await {
                return Ok(());
            }
            while let Some(message) = self.steering.take() {
                self.record(SessionUpdate::UserMessageChunk(ContentChunk::new(
                    ContentBlock::from(message.clone()),
                )));
                let search = ToolCall::new(next_tool_call_id(), format!("Search for {message}"))
                    .kind(ToolKind::Search);
                let found = format!("{path}:12");
                if self
                    .step(cx, search, ToolCallStatus::Completed, found)
                    .await?
                {
                    return Ok(());
                }
                steered.push(message);
            }
            match beat {
                Beat::Say(text) => self.say(cx, text).await?,
                Beat::Call(call) => {
                    let (call, content) = *call;
                    if self
                        .step(cx, call, ToolCallStatus::Completed, content)
                        .await?
                    {
                        return Ok(());
                    }
                }
            }
        }
        if fails {
            return Err(Error::internal_error().data("the turn failed after its work, as asked"));
        }
        let answer = "Done: the parser reads its fixtures from tests/fixtures, and the tests pass.";
        if steered.is_empty() {
            self.say(cx, answer).await
        } else {
            let asked = steered.join("; ");
            self.say(
                cx,
                &format!("{answer} I looked into what you added too: {asked}"),
            )
            .await
        }
    }

    /// Start `call`, and a moment later finish it as `status` with `content`; true when the
    /// turn was cancelled meanwhile.
    async fn step(
        &self,
        cx: &ConnectionTo<Client>,
        call: ToolCall,
        status: ToolCallStatus,
        content: impl Into<ToolCallContent>,
    ) -> Result<bool, Error> {
        let id = call.tool_call_id.to_string();
        let call = call.status(ToolCallStatus::InProgress);
        self.update(cx, SessionUpdate::ToolCall(call))?;
        if self.cancel.sleep(Duration::from_millis(800)).await {
            return Ok(true);
        }
        let fields = ToolCallUpdateFields::new()
            .status(status)
            .content(vec![content.into()]);
        self.finish_tool(cx, &id, fields)?;
        Ok(false)
    }

    /// Compact the context: the compaction's start, its summary streamed, then its end, for
    /// a client that asked for compaction updates; others get a message saying so, as agents
    /// fall back. History keeps the finished compaction whole, as replay sends it.
    async fn compact(&self, cx: &ConnectionTo<Client>) -> Result<(), Error> {
        if !supports_compaction(&self.client) {
            return self.say(cx, "Context compacted.").await;
        }
        let id = format!("compaction-{}", TOOL_CALLS.fetch_add(1, Ordering::Relaxed));
        let summary = ["## Kept\n\n", "The user is trying out compaction."];
        let started = CompactionUpdate::new(id.clone(), CompactionStatus::InProgress);
        notify(
            cx,
            &self.session_id,
            SessionUpdate::CompactionUpdate(started),
        )?;
        for part in summary {
            tokio::time::sleep(Duration::from_millis(300)).await;
            let chunk = CompactionSummaryChunk::new(id.clone(), ContentBlock::from(part));
            notify(
                cx,
                &self.session_id,
                SessionUpdate::CompactionSummaryChunk(chunk),
            )?;
        }
        let status = if self.cancel.is_cancelled() {
            CompactionStatus::Cancelled
        } else {
            CompactionStatus::Completed
        };
        // Completing without a summary keeps the streamed one.
        let finished = CompactionUpdate::new(id.clone(), status.clone());
        notify(
            cx,
            &self.session_id,
            SessionUpdate::CompactionUpdate(finished),
        )?;
        let mut whole = CompactionUpdate::new(id, status.clone());
        if status == CompactionStatus::Completed {
            whole = whole.summary(vec![ContentBlock::from(summary.concat())]);
        }
        self.record(SessionUpdate::CompactionUpdate(whole));
        self.say(cx, "Compacted.").await
    }

    /// Tell the person something outside the conversation: a notice, for a client that asked
    /// for them, which history doesn't keep; others get a message saying it, as agents fall
    /// back.
    async fn notice(&self, cx: &ConnectionTo<Client>) -> Result<(), Error> {
        if !supports_notices(&self.client) {
            return self.say(cx, "You're near this week's limit.").await;
        }
        let notice = Notice::new(NoticeSeverity::Warning, "You're near this week's limit")
            .description("It resets on Monday.".to_owned());
        notify(cx, &self.session_id, SessionUpdate::Notice(notice))?;
        self.say(cx, "I told you about the limit.").await
    }

    /// Delegate to two subagents, as ACP's draft Subagent Sessions RFD reports them: each is
    /// announced on this session, sent its task as a session message, works in its own
    /// session, and goes idle. Clients that didn't ask for subagents get the result only.
    async fn delegate(&self, cx: &ConnectionTo<Client>) -> Result<(), Error> {
        if !supports_subagents(&self.client) {
            return self
                .say(cx, "Robie counted 12 files; Ada found nothing to fix.")
                .await;
        }
        let parent = self.session_id.clone();
        let child = |name: &str| SessionId::new(format!("{parent}:{name}"));
        let (robie, ada) = (child("robie"), child("ada"));
        let running = || StateUpdate::Running(RunningStateUpdate::new());
        let idle = |reason: Option<IdleStopReason>| {
            StateUpdate::Idle(IdleStateUpdate::new().stop_reason(reason))
        };
        for (id, title, description) in [
            (&robie, "Robie", "Counts the files under src/"),
            (&ada, "Ada", "Reviews the change"),
        ] {
            let announce = SubagentUpdate::new(id.clone())
                .title(title.to_owned())
                .description(description.to_owned())
                .capabilities(
                    SubagentSessionCapabilities::new().cancel(SessionCancelCapabilities::new()),
                )
                .state(running());
            self.update(cx, SessionUpdate::SubagentUpdate(announce))?;
            let task = vec![ContentBlock::from(format!("{description}, please."))];
            let outgoing = SessionMessage::new(format!("to-{title}"))
                .sender_session_id(parent.clone())
                .recipient_session_id(id.clone())
                .content(MaybeUndefined::Value(task.clone()));
            self.update(cx, SessionUpdate::SessionMessage(outgoing))?;
            let incoming = SessionMessage::new("task")
                .sender_session_id(parent.clone())
                .recipient_session_id(id.clone())
                .content(MaybeUndefined::Value(task));
            notify(cx, id, SessionUpdate::SessionMessage(incoming))?;
        }
        tokio::time::sleep(Duration::from_millis(300)).await;
        let read = next_tool_call_id();
        notify(
            cx,
            &robie,
            SessionUpdate::ToolCall(
                ToolCall::new(read.clone(), "Read src")
                    .kind(ToolKind::Read)
                    .status(ToolCallStatus::Completed),
            ),
        )?;
        // A subagent asks the user too, in its own session.
        let note = next_tool_call_id();
        let title = "Write count.txt".to_owned();
        notify(
            cx,
            &robie,
            SessionUpdate::ToolCall(
                ToolCall::new(note.clone(), title.clone()).kind(ToolKind::Edit),
            ),
        )?;
        let permission = RequestPermissionRequest::new(
            robie.clone(),
            ToolCallUpdate::new(note.clone(), ToolCallUpdateFields::new().title(title)),
            vec![
                PermissionOption::new("allow", "Allow", PermissionOptionKind::AllowOnce),
                PermissionOption::new("reject", "Reject", PermissionOptionKind::RejectOnce),
            ],
        );
        let allowed = matches!(
            cx.send_request(permission).block_task().await?.outcome,
            RequestPermissionOutcome::Selected(selected) if selected.option_id.to_string() == "allow"
        );
        let status = if allowed {
            ToolCallStatus::Completed
        } else {
            ToolCallStatus::Failed
        };
        notify(
            cx,
            &robie,
            SessionUpdate::ToolCallUpdate(ToolCallUpdate::new(
                note,
                ToolCallUpdateFields::new().status(status),
            )),
        )?;
        for chunk in ["There are ", "12 files."] {
            let chunk = ContentChunk::new(ContentBlock::from(chunk));
            notify(cx, &robie, SessionUpdate::AgentMessageChunk(chunk))?;
        }
        self.update(
            cx,
            SessionUpdate::SubagentUpdate(
                SubagentUpdate::new(robie.clone()).state(idle(Some(IdleStopReason::EndTurn))),
            ),
        )?;
        tokio::time::sleep(Duration::from_millis(300)).await;
        let chunk = ContentChunk::new(ContentBlock::from("Nothing to fix."));
        notify(cx, &ada, SessionUpdate::AgentMessageChunk(chunk))?;
        self.update(
            cx,
            SessionUpdate::SubagentUpdate(
                SubagentUpdate::new(ada).state(idle(Some(IdleStopReason::EndTurn))),
            ),
        )?;
        self.say(cx, "Robie counted 12 files; Ada found nothing to fix.")
            .await
    }

    /// The same delegation in the RFD's earlier draft, which some adapters still send.
    async fn delegate_legacy(&self, cx: &ConnectionTo<Client>) -> Result<(), Error> {
        if !supports_subagents(&self.client) {
            return self.say(cx, "Robie counted 12 files.").await;
        }
        let parent = self.session_id.to_string();
        let robie = format!("{parent}:robie");
        cx.send_notification(UntypedMessage::new(
            "session/update",
            serde_json::json!({
                "sessionId": parent,
                "update": {
                    "sessionUpdate": "subagent_spawned",
                    "subagentSessionId": robie,
                    "name": "Robie",
                    "task": "Count the files",
                    "prompt": "Count the files under src/.",
                    "capabilities": {}
                }
            }),
        )?)?;
        let chunk = ContentChunk::new(ContentBlock::from("There are 12 files."));
        notify(
            cx,
            &SessionId::new(robie.as_str()),
            SessionUpdate::AgentMessageChunk(chunk),
        )?;
        cx.send_notification(UntypedMessage::new(
            "session/update",
            serde_json::json!({
                "sessionId": parent,
                "update": {
                    "sessionUpdate": "subagent_state_update",
                    "subagentSessionId": robie,
                    "state": "completed"
                }
            }),
        )?)?;
        self.say(cx, "Robie counted 12 files.").await
    }

    /// Switch modes on the agent's own initiative, as a "leave plan mode" tool would.
    async fn switch_mode(&self, cx: &ConnectionTo<Client>) -> Result<(), Error> {
        let (target, options) = {
            let mut state = lock(&self.state);
            let booleans = state.client_supports_booleans();
            let Some(session) = state.live.get_mut(&self.session_id) else {
                return Ok(());
            };
            let target = if session.settings.mode == "ask" {
                "code"
            } else {
                "ask"
            };
            session.settings.mode = target.to_owned();
            (target, session.settings.config_options(booleans))
        };
        self.update(
            cx,
            SessionUpdate::CurrentModeUpdate(CurrentModeUpdate::new(target)),
        )?;
        self.update(
            cx,
            SessionUpdate::ConfigOptionUpdate(ConfigOptionUpdate::new(options)),
        )?;
        self.say(cx, &format!("I switched to {target} mode.")).await
    }

    /// Ask permission, then withdraw the request with `$/cancel_request` before it's answered.
    async fn withdraw(&self, cx: &ConnectionTo<Client>) -> Result<(), Error> {
        let id = next_tool_call_id();
        let title = "Delete everything".to_owned();
        self.update(
            cx,
            SessionUpdate::ToolCall(
                ToolCall::new(id.clone(), title.clone()).kind(ToolKind::Delete),
            ),
        )?;
        let permission = RequestPermissionRequest::new(
            self.session_id.clone(),
            ToolCallUpdate::new(id.clone(), ToolCallUpdateFields::new().title(title)),
            vec![
                PermissionOption::new("allow", "Allow", PermissionOptionKind::AllowOnce),
                PermissionOption::new("reject", "Reject", PermissionOptionKind::RejectOnce),
            ],
        );
        let pending = cx.send_request(permission);
        if !self.cancel.sleep(Duration::from_millis(1500)).await {
            pending.cancel()?;
        }
        let outcome = pending.block_task().await;
        self.finish_tool(
            cx,
            &id,
            ToolCallUpdateFields::new().status(ToolCallStatus::Failed),
        )?;
        match outcome {
            Err(error) if error.code == ErrorCode::RequestCancelled => {
                self.say(cx, "I withdrew that permission request.").await
            }
            Err(error) => {
                self.say(cx, &format!("The permission request failed: {error}"))
                    .await
            }
            Ok(_) => {
                self.say(cx, "You answered before I withdrew the request.")
                    .await
            }
        }
    }

    /// Extension methods: the client must answer an unknown `_` request with "method not
    /// found" and ignore an unknown `_` notification.
    async fn extension(&self, cx: &ConnectionTo<Client>) -> Result<(), Error> {
        cx.send_notification(UntypedMessage::new(
            "_weave_fake/hello",
            serde_json::json!({}),
        )?)?;
        let request = UntypedMessage::new("_weave_fake/ping", serde_json::json!({"echo": 1}))?;
        match cx.send_request(request).block_task().await {
            Err(error) if error.code == ErrorCode::MethodNotFound => {
                self.say(
                    cx,
                    "The client answered _weave_fake/ping with method not found.",
                )
                .await
            }
            Err(error) => {
                self.say(
                    cx,
                    &format!("_weave_fake/ping failed unexpectedly: {error}"),
                )
                .await
            }
            Ok(_) => {
                self.say(cx, "The client unexpectedly handled _weave_fake/ping.")
                    .await
            }
        }
    }

    /// `tool <name> <json>`: call a tool on the session's `weave` MCP server, shown as an MCP
    /// tool call.
    async fn call_tool(&self, cx: &ConnectionTo<Client>, args: &str) -> Result<(), Error> {
        let (tool, arguments) = args.split_once(char::is_whitespace).unwrap_or((args, "{}"));
        let Ok(serde_json::Value::Object(arguments)) =
            serde_json::from_str::<serde_json::Value>(arguments.trim())
        else {
            return self.say(cx, "Usage: tool <name> <JSON object>").await;
        };
        let id = next_tool_call_id();
        self.update(
            cx,
            SessionUpdate::ToolCall(
                ToolCall::new(id.clone(), format!("weave.{tool}"))
                    .kind(ToolKind::Other)
                    .status(ToolCallStatus::InProgress)
                    .raw_input(serde_json::Value::Object(arguments.clone())),
            ),
        )?;
        let stdio = lock(&self.state).config.stdio_mcp.clone();
        match crate::mcp::call_tool(cx, &self.mcp_servers, &stdio, tool, arguments).await {
            Ok(result) => {
                let text = crate::mcp::result_text(&result);
                let failed = result.get("isError") == Some(&serde_json::Value::Bool(true));
                self.finish_tool(
                    cx,
                    &id,
                    ToolCallUpdateFields::new()
                        .status(if failed {
                            ToolCallStatus::Failed
                        } else {
                            ToolCallStatus::Completed
                        })
                        .content(vec![ContentBlock::from(text.clone()).into()])
                        .raw_output(result),
                )?;
                let how = if failed { "failed" } else { "answered" };
                self.say(cx, &format!("{tool} {how}: {text}")).await
            }
            Err(why) => {
                self.finish_tool(
                    cx,
                    &id,
                    ToolCallUpdateFields::new().status(ToolCallStatus::Failed),
                )?;
                self.say(cx, &format!("{tool} couldn't be called: {why}"))
                    .await
            }
        }
    }

    /// `mcp-legacy`: open the `weave` MCP server with `initialize`, as an MCP client before
    /// 2026-07-28 would.
    async fn mcp_legacy(&self, cx: &ConnectionTo<Client>) -> Result<(), Error> {
        let stdio = lock(&self.state).config.stdio_mcp.clone();
        match crate::mcp::initialize(cx, &self.mcp_servers, &stdio).await {
            Ok(result) => self.say(cx, &format!("weave initialized: {result}")).await,
            Err(why) => {
                self.say(cx, &format!("weave refused initialize: {why}"))
                    .await
            }
        }
    }

    /// Say the names from `tools/list`, or the whole declaration of one named tool.
    async fn list_tools(&self, cx: &ConnectionTo<Client>, name: &str) -> Result<(), Error> {
        let stdio = lock(&self.state).config.stdio_mcp.clone();
        match crate::mcp::list_tools(cx, &self.mcp_servers, &stdio).await {
            Ok(listed) if !name.is_empty() => {
                let tool = listed["tools"]
                    .as_array()
                    .and_then(|tools| tools.iter().find(|tool| tool["name"] == name));
                self.say(
                    cx,
                    &format!(
                        "tools answered: {}",
                        tool.unwrap_or(&serde_json::Value::Null)
                    ),
                )
                .await
            }
            Ok(listed) => {
                let names: Vec<&str> = listed
                    .get("tools")
                    .and_then(serde_json::Value::as_array)
                    .map(|tools| {
                        tools
                            .iter()
                            .filter_map(|tool| tool.get("name").and_then(serde_json::Value::as_str))
                            .collect()
                    })
                    .unwrap_or_default();
                self.say(cx, &format!("Tools: {}.", names.join(", "))).await
            }
            Err(why) => self.say(cx, &format!("Listing tools failed: {why}")).await,
        }
    }

    async fn list_mcp_servers(&self, cx: &ConnectionTo<Client>) -> Result<(), Error> {
        if self.mcp_servers.is_empty() {
            return self.say(cx, "The client sent no MCP servers.").await;
        }
        let servers = self
            .mcp_servers
            .iter()
            .map(|server| match server {
                McpServer::Stdio(server) => {
                    format!("{} (stdio {})", server.name, server.command.display())
                }
                McpServer::Http(server) => format!("{} (http {})", server.name, server.url),
                McpServer::Sse(server) => format!("{} (sse {})", server.name, server.url),
                McpServer::Acp(server) => format!("{} (acp {})", server.name, server.server_id.0),
                _ => "an MCP server of an unknown transport".to_owned(),
            })
            .collect::<Vec<_>>()
            .join("; ");
        self.say(cx, &format!("MCP servers: {servers}.")).await
    }
}

/// A step of [`Turn::narrate`]: a line of commentary, or a tool call and what it finds.
enum Beat {
    Say(&'static str),
    Call(Box<(ToolCall, ToolCallContent)>),
}

impl Beat {
    fn call(call: ToolCall, content: impl Into<ToolCallContent>) -> Self {
        Self::Call(Box::new((call, content.into())))
    }
}

/// " Attachments: …" for a prompt's non-text blocks, or nothing.
fn describe_attachments(prompt: &[ContentBlock]) -> String {
    let attachments: Vec<String> = prompt
        .iter()
        .filter_map(|block| match block {
            ContentBlock::Image(image) => Some(format!("image {}", image.mime_type)),
            ContentBlock::Audio(audio) => Some(format!("audio {}", audio.mime_type)),
            ContentBlock::Resource(_) => Some("embedded resource".to_owned()),
            ContentBlock::ResourceLink(link) => Some(format!("link {}", link.name)),
            _ => None,
        })
        .collect();
    if attachments.is_empty() {
        String::new()
    } else {
        format!(" Attachments: {}.", attachments.join(", "))
    }
}

fn capitalize(word: &str) -> String {
    let mut chars = word.chars();
    chars
        .next()
        .map(|first| first.to_uppercase().chain(chars).collect())
        .unwrap_or_default()
}

fn describe(value: &ElicitationContentValue) -> String {
    match value {
        ElicitationContentValue::String(text) => text.clone(),
        ElicitationContentValue::Integer(number) => number.to_string(),
        ElicitationContentValue::Number(number) => number.to_string(),
        ElicitationContentValue::Boolean(flag) => flag.to_string(),
        ElicitationContentValue::StringArray(items) => format!("[{}]", items.join(" ")),
        _ => "?".to_owned(),
    }
}

pub(crate) fn notify(
    cx: &ConnectionTo<Client>,
    session_id: &SessionId,
    update: SessionUpdate,
) -> Result<(), Error> {
    cx.send_notification(SessionNotification::new(session_id.clone(), update))
}
