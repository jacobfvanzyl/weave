//! The root thread and its ACP session have separate identities. Only reopening before the
//! first prompt can replace that session. Translate its root at the boundary
//! with the agent, leaving every subagent's id and the protocol trace alone.

use agent_client_protocol::schema::MaybeUndefined;
use weave_acp_core::AgentEvent;
use weave_acp_core::AgentHandle;
use weave_acp_core::schema::ElicitationMode;
use weave_acp_core::schema::ElicitationScope;
use weave_acp_core::schema::SessionConfigKind;
use weave_acp_core::schema::SessionConfigOptionValue;
use weave_acp_core::schema::SessionConfigSelectOptions;
use weave_acp_core::schema::SessionUpdate;
use weave_host_protocol::threads::ThreadId;

use super::Snapshot;

#[derive(Clone)]
pub(crate) struct AcpSession {
    thread: ThreadId,
    pub(super) id: ThreadId,
}

impl AcpSession {
    pub(super) fn new(thread: &ThreadId, id: Option<&ThreadId>) -> Self {
        Self {
            thread: thread.clone(),
            id: id.unwrap_or(thread).clone(),
        }
    }

    pub(crate) fn for_agent(&self, thread: &ThreadId) -> ThreadId {
        if thread == &self.thread {
            self.id.clone()
        } else {
            thread.clone()
        }
    }

    pub(super) fn for_clients(&self, event: &mut AgentEvent) {
        if self.thread == self.id {
            return;
        }
        let session = match event {
            AgentEvent::SessionUpdate(update) => {
                // A parent-child message also names its endpoints inside the payload,
                // including when it arrives in the child's own transcript.
                if let SessionUpdate::SessionMessage(message) = &mut update.update {
                    for endpoint in [
                        &mut message.sender_session_id,
                        &mut message.recipient_session_id,
                    ] {
                        if let MaybeUndefined::Value(id) = endpoint
                            && *id == self.id
                        {
                            id.clone_from(&self.thread);
                        }
                    }
                }
                &mut update.session_id
            }
            AgentEvent::PermissionRequested(permission) => &mut permission.request.session_id,
            AgentEvent::ElicitationRequested(elicitation) => {
                let scope = match &mut elicitation.request.mode {
                    ElicitationMode::Form(form) => &mut form.scope,
                    ElicitationMode::Url(url) => &mut url.scope,
                    _ => return,
                };
                let ElicitationScope::Session(scope) = scope else {
                    return;
                };
                &mut scope.session_id
            }
            AgentEvent::TurnEnded { session_id, .. } | AgentEvent::Steered { session_id, .. } => {
                session_id
            }
            _ => return,
        };
        if session == &self.id {
            session.clone_from(&self.thread);
        }
    }
}

/// Reapply selections the new version still offers. Do this before giving up
/// the old process, so a refusal cannot strand a draft in the wrong mode.
pub(super) async fn restore_settings(
    agent: &AgentHandle,
    id: &ThreadId,
    before: &Snapshot,
    after: &mut Snapshot,
) -> Result<(), agent_client_protocol::Error> {
    if let (Some(previous), Some(next)) = (&before.modes, &mut after.modes)
        && previous.current_mode_id != next.current_mode_id
        && next
            .available_modes
            .iter()
            .any(|mode| mode.id == previous.current_mode_id)
    {
        agent
            .set_mode(id.clone(), previous.current_mode_id.clone())
            .await?;
        next.current_mode_id.clone_from(&previous.current_mode_id);
    }
    for previous in &before.config_options {
        let Some(next) = after
            .config_options
            .iter()
            .find(|option| option.id == previous.id)
        else {
            continue;
        };
        let value = match (&previous.kind, &next.kind) {
            (SessionConfigKind::Select(a), SessionConfigKind::Select(b))
                if a.current_value != b.current_value =>
            {
                let offered = match &b.options {
                    SessionConfigSelectOptions::Ungrouped(options) => {
                        options.iter().any(|o| o.value == a.current_value)
                    }
                    SessionConfigSelectOptions::Grouped(groups) => groups
                        .iter()
                        .any(|group| group.options.iter().any(|o| o.value == a.current_value)),
                    _ => false,
                };
                if !offered {
                    continue;
                }
                SessionConfigOptionValue::value_id(a.current_value.clone())
            }
            (SessionConfigKind::Boolean(a), SessionConfigKind::Boolean(b))
                if a.current_value != b.current_value =>
            {
                SessionConfigOptionValue::boolean(a.current_value)
            }
            _ => continue,
        };
        after.config_options = agent
            .set_config_option(id.clone(), previous.id.clone(), value)
            .await?;
    }
    Ok(())
}
