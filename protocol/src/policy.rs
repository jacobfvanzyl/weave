//! Answering permission requests without asking anyone, by a [`PermissionPolicy`]: as the
//! Host does for headless threads, and `weave agents smoke` for its one turn. The Host offers
//! what a headless thread's policy would reject to a person attached to the thread first, and
//! the policy's answer applies when nobody answers in time (WVE-147). A person can also opt
//! selected work into waiting through detachment (WVE-281).

use std::collections::HashMap;

use agent_client_protocol::v1::schema::PermissionOptionKind;
use agent_client_protocol::v1::schema::RequestPermissionOutcome;
use agent_client_protocol::v1::schema::RequestPermissionRequest;
use agent_client_protocol::v1::schema::RequestPermissionResponse;
use agent_client_protocol::v1::schema::SelectedPermissionOutcome;
use agent_client_protocol::v1::schema::SessionUpdate;
use agent_client_protocol::v1::schema::ToolCallId;
use agent_client_protocol::v1::schema::ToolKind;
use serde::Deserialize;
use serde::Serialize;

/// Host and Dispatcher support for the person's bounded wait policy.
pub const WAIT_FEATURE: &str = "wait_for_person";

/// How a thread's permission requests are answered.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct PermissionPolicy {
    /// Tool kinds approved without asking anyone.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub approve: Vec<ToolKind>,
    /// What happens to the rest.
    #[serde(default)]
    pub otherwise: Unapproved,
}

/// What happens to permission requests a policy doesn't approve.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum Unapproved {
    /// Ask the attached clients, and wait for one if none is attached.
    #[default]
    Ask,
    /// Reject them, and dismiss elicitations: nobody is there to answer. The Host offers them
    /// to a person attached to the thread first, and rejects or dismisses them when nobody
    /// answers in time or nobody is attached.
    Reject,
    /// Offer the request even unattended. At the deadline reject it or dismiss the question.
    Wait,
}

impl PermissionPolicy {
    /// Ask attached clients, waiting for one when none is attached: an interactive thread.
    pub fn ask() -> Self {
        Self::default()
    }

    /// Approve `kinds` and reject the rest: nobody is there to ask.
    pub fn headless(approve: Vec<ToolKind>) -> Self {
        Self {
            approve,
            otherwise: Unapproved::Reject,
        }
    }

    /// Whether anything is answered without a client.
    pub fn is_headless(&self) -> bool {
        !self.approve.is_empty() || self.otherwise != Unapproved::Ask
    }

    /// The answer to `request` for a tool of `kind`: allowed once if the kind is approved,
    /// rejected once if the policy rejects the rest, or `None` for a person to answer.
    pub fn answer(
        &self,
        request: &RequestPermissionRequest,
        kind: ToolKind,
    ) -> Option<RequestPermissionResponse> {
        if self.approve.contains(&kind)
            && let Some(answer) = choose(
                request,
                &[
                    PermissionOptionKind::AllowOnce,
                    PermissionOptionKind::AllowAlways,
                ],
            )
        {
            return Some(answer);
        }
        match self.otherwise {
            Unapproved::Ask => None,
            Unapproved::Reject | Unapproved::Wait => Some(
                choose(
                    request,
                    &[
                        PermissionOptionKind::RejectOnce,
                        PermissionOptionKind::RejectAlways,
                    ],
                )
                // With no way to say no, it's answered as a cancelled turn's would be.
                .unwrap_or_else(|| {
                    RequestPermissionResponse::new(RequestPermissionOutcome::Cancelled)
                }),
            ),
        }
    }

    /// Whether elicitations are dismissed, as nobody is there to answer them, unless a person
    /// attached to the thread answers first.
    pub fn dismisses_elicitations(&self) -> bool {
        self.otherwise != Unapproved::Ask
    }

    /// A delegated thread approves only what both policies allow (ADR 0020). Only the
    /// person may opt a thread into Wait. A delegate can't inherit it, request it or
    /// turn a bounded wait into an unlimited Ask (WVE-281).
    pub fn within(&self, ceiling: &PermissionPolicy) -> PermissionPolicy {
        PermissionPolicy {
            approve: self
                .approve
                .iter()
                .filter(|kind| ceiling.approve.contains(kind))
                .copied()
                .collect(),
            otherwise: match (self.otherwise, ceiling.otherwise) {
                (Unapproved::Ask, Unapproved::Ask) => Unapproved::Ask,
                _ => Unapproved::Reject,
            },
        }
    }
}

/// The first option of the earliest kind in `preference`.
fn choose(
    request: &RequestPermissionRequest,
    preference: &[PermissionOptionKind],
) -> Option<RequestPermissionResponse> {
    preference.iter().find_map(|kind| {
        request
            .options
            .iter()
            .find(|option| option.kind == *kind)
            .map(|option| {
                RequestPermissionResponse::new(RequestPermissionOutcome::Selected(
                    SelectedPermissionOutcome::new(option.option_id.clone()),
                ))
            })
    })
}

/// Each tool call's kind as the agent reported it: agents may leave the kind out of the
/// permission request that follows a tool call.
#[derive(Default)]
pub struct ToolKinds(HashMap<ToolCallId, ToolKind>);

impl ToolKinds {
    pub fn observe(&mut self, update: &SessionUpdate) {
        match update {
            SessionUpdate::ToolCall(call) => {
                self.0.insert(call.tool_call_id.clone(), call.kind);
            }
            SessionUpdate::ToolCallUpdate(update) => {
                if let Some(kind) = update.fields.kind {
                    self.0.insert(update.tool_call_id.clone(), kind);
                }
            }
            _ => {}
        }
    }

    /// The kind of tool `request` asks about, from the request or else its tool call.
    pub fn of(&self, request: &RequestPermissionRequest) -> ToolKind {
        let call = &request.tool_call;
        call.fields
            .kind
            .or_else(|| self.0.get(&call.tool_call_id).copied())
            .unwrap_or(ToolKind::Other)
    }
}

#[cfg(test)]
mod tests {
    use agent_client_protocol::v1::schema::PermissionOption;
    use agent_client_protocol::v1::schema::ToolCall;
    use agent_client_protocol::v1::schema::ToolCallUpdate;
    use agent_client_protocol::v1::schema::ToolCallUpdateFields;
    use pretty_assertions::assert_eq;

    use super::*;

    #[test]
    fn only_a_person_can_select_a_bounded_wait() {
        let wait = PermissionPolicy {
            otherwise: Unapproved::Wait,
            ..Default::default()
        };
        assert!(wait.is_headless());
        assert!(wait.dismisses_elicitations());
        let reject = PermissionPolicy::headless(Vec::new());
        for other in [&wait, &reject, &PermissionPolicy::ask()] {
            assert_eq!(wait.within(other), reject);
            assert_eq!(other.within(&wait), reject);
        }
    }

    #[test]
    fn a_policy_within_another_approves_and_asks_no_more_than_it() {
        let ceiling = PermissionPolicy {
            approve: vec![ToolKind::Read, ToolKind::Search],
            otherwise: Unapproved::Ask,
        };
        let asked = PermissionPolicy::headless(vec![ToolKind::Read, ToolKind::Execute]);
        assert_eq!(
            asked.within(&ceiling),
            PermissionPolicy::headless(vec![ToolKind::Read])
        );
        let asking = PermissionPolicy {
            approve: vec![ToolKind::Search, ToolKind::Edit],
            otherwise: Unapproved::Ask,
        };
        assert_eq!(
            asking.within(&ceiling),
            PermissionPolicy {
                approve: vec![ToolKind::Search],
                otherwise: Unapproved::Ask,
            }
        );
        // Under a headless ceiling nobody is there to ask.
        assert_eq!(
            asking.within(&PermissionPolicy::headless(vec![ToolKind::Edit])),
            PermissionPolicy::headless(vec![ToolKind::Edit])
        );
        assert_eq!(ceiling.within(&ceiling), ceiling);
    }

    fn request() -> RequestPermissionRequest {
        RequestPermissionRequest::new(
            "s1",
            ToolCallUpdate::new("t1", ToolCallUpdateFields::new()),
            vec![
                PermissionOption::new("always", "Always", PermissionOptionKind::AllowAlways),
                PermissionOption::new("once", "Once", PermissionOptionKind::AllowOnce),
                PermissionOption::new("no", "No", PermissionOptionKind::RejectOnce),
            ],
        )
    }

    fn selected(option: &str) -> Option<RequestPermissionResponse> {
        Some(RequestPermissionResponse::new(
            RequestPermissionOutcome::Selected(SelectedPermissionOutcome::new(option.to_owned())),
        ))
    }

    #[test]
    fn approved_kinds_are_allowed_once_and_the_rest_follow_the_policy() {
        let headless = PermissionPolicy::headless(vec![ToolKind::Read]);
        assert_eq!(
            headless.answer(&request(), ToolKind::Read),
            selected("once")
        );
        assert_eq!(
            headless.answer(&request(), ToolKind::Execute),
            selected("no")
        );
        assert_eq!(
            PermissionPolicy::ask().answer(&request(), ToolKind::Read),
            None
        );
        assert!(headless.dismisses_elicitations());
        assert!(!PermissionPolicy::ask().dismisses_elicitations());
    }

    #[test]
    fn a_request_without_a_rejection_is_cancelled() {
        let mut request = request();
        request
            .options
            .retain(|option| option.kind != PermissionOptionKind::RejectOnce);
        assert_eq!(
            PermissionPolicy::headless(Vec::new()).answer(&request, ToolKind::Edit),
            Some(RequestPermissionResponse::new(
                RequestPermissionOutcome::Cancelled
            ))
        );
    }

    #[test]
    fn a_requests_kind_comes_from_its_tool_call_when_left_out() {
        let mut kinds = ToolKinds::default();
        assert_eq!(kinds.of(&request()), ToolKind::Other);
        kinds.observe(&SessionUpdate::ToolCall(
            ToolCall::new("t1", "Write a.rs").kind(ToolKind::Edit),
        ));
        assert_eq!(kinds.of(&request()), ToolKind::Edit);
    }
}
