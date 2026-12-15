//! Executable ordering rules. This in-memory reference keeps the complete public
//! record for equality checks. It neither dispatches tools nor persists effects.

use std::collections::BTreeMap;
use std::collections::BTreeSet;
use std::collections::VecDeque;

use crate::Action;
use crate::Answer;
use crate::Body;
use crate::Content;
use crate::Cursor;
use crate::Event;
use crate::Frame;
use crate::Protocol;
use crate::Record;
use crate::Rejection;
use crate::ToolOutcome;
use crate::TurnOutcome;

#[derive(Debug, PartialEq, Eq)]
pub enum ReplayError {
    WrongThread,
    WrongJournal,
    ExpectedAttach,
    ExpectedEvent,
    Gap { expected: u64 },
    Conflict,
    InvalidTransition,
    InvalidCommand(Rejection),
}

/// Reference state for one Thread and journal generation.
#[derive(Debug)]
pub struct Journal {
    thread: String,
    journal: String,
    records: Vec<Record>,
    keys: BTreeMap<String, usize>,
    submitted: BTreeSet<String>,
    queue: VecDeque<String>,
    running: Option<Turn>,
}

#[derive(Debug, Default)]
struct Turn {
    id: String,
    cancelling: bool,
    parts: BTreeMap<String, String>,
    open: BTreeSet<String>,
    calls: BTreeMap<String, Call>,
    requests: BTreeMap<String, Request>,
}

#[derive(Debug, PartialEq, Eq)]
enum Call {
    AwaitingApproval,
    Ready,
    Running,
    Ended(ToolOutcome),
}

#[derive(Debug)]
enum Request {
    Question,
    Approval(String),
    Closed,
}

fn content_valid(parts: &[Content]) -> bool {
    parts.iter().all(|part| match part {
        Content::Text { text } => !text.is_empty(),
        Content::Attachment { id, media_type } => !id.is_empty() && !media_type.is_empty(),
    })
}

impl Journal {
    pub fn new(thread: String, journal: String) -> Result<Self, ReplayError> {
        if !thread.strip_prefix("wt-").is_some_and(|id| {
            id.len() == 22
                && id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        }) {
            return Err(ReplayError::WrongThread);
        }
        if journal.is_empty() {
            return Err(ReplayError::WrongJournal);
        }
        Ok(Self {
            thread,
            journal,
            records: Vec::new(),
            keys: BTreeMap::new(),
            submitted: BTreeSet::new(),
            queue: VecDeque::new(),
            running: None,
        })
    }

    pub fn head(&self) -> Cursor {
        Cursor {
            journal: self.journal.clone(),
            seq: self.records.len() as u64,
        }
    }

    /// A foreign or future position requires reset, never an empty replay.
    pub fn after(&self, cursor: &Cursor) -> Option<&[Record]> {
        if cursor.journal != self.journal {
            return None;
        }
        self.records.get(usize::try_from(cursor.seq).ok()?..)
    }

    /// Replay through one captured head, then emit the boundary before live delivery.
    /// The authority must buffer concurrent commits while it sends this stream.
    pub fn attach(&self, frame: &Frame) -> Result<impl Iterator<Item = Frame> + '_, ReplayError> {
        if frame.thread_id != self.thread {
            return Err(ReplayError::WrongThread);
        }
        let Body::Attach { after } = &frame.body else {
            return Err(ReplayError::ExpectedAttach);
        };
        let records = match after {
            None => Some(self.records.as_slice()),
            Some(cursor) => self.after(cursor),
        };
        let head = self.head();
        let boundary = if records.is_some() {
            Body::Attached { head }
        } else {
            Body::ResetRequired { head }
        };
        Ok(records
            .into_iter()
            .flatten()
            .map(|record| Body::Event {
                journal: self.journal.clone(),
                record: record.clone(),
            })
            .chain(std::iter::once(boundary))
            .map(|body| Frame {
                protocol: Protocol::V1,
                thread_id: self.thread.clone(),
                body,
            }))
    }

    pub fn running(&self) -> Option<&str> {
        self.running.as_ref().map(|t| t.id.as_str())
    }

    pub fn queued(&self) -> impl Iterator<Item = &str> {
        self.queue.iter().map(String::as_str)
    }

    pub fn pending(&self) -> impl Iterator<Item = &str> {
        self.running.iter().filter(|t| !t.cancelling).flat_map(|t| {
            t.requests
                .iter()
                .filter(|(_, r)| !matches!(r, Request::Closed))
                .map(|(id, _)| id.as_str())
        })
    }

    pub fn text(&self, part_id: &str) -> Option<&str> {
        self.running
            .as_ref()?
            .parts
            .get(part_id)
            .map(String::as_str)
    }

    /// Check an authenticated command before committing. A previous receipt wins
    /// even after the turn ends. None means a new acceptance can be committed.
    pub fn check(&self, frame: &Frame) -> Result<Option<Cursor>, Rejection> {
        let Body::Command {
            journal,
            key,
            turn_id,
            action,
        } = &frame.body
        else {
            return Err(Rejection::Invalid);
        };
        if frame.thread_id != self.thread || *journal != self.journal {
            return Err(Rejection::StaleJournal);
        }
        self.check_action(key, turn_id, action)
    }

    fn check_action(
        &self,
        key: &str,
        id: &str,
        action: &Action,
    ) -> Result<Option<Cursor>, Rejection> {
        if key.is_empty() || id.is_empty() {
            return Err(Rejection::Invalid);
        }
        if let Some(index) = self.keys.get(key) {
            let record = &self.records[*index];
            if record.turn_id == id
                && matches!(&record.event,
                Event::CommandAccepted { action: old, .. } if old == action)
            {
                return Ok(Some(Cursor {
                    journal: self.journal.clone(),
                    seq: record.seq,
                }));
            }
            return Err(Rejection::KeyConflict);
        }
        if let Action::Submit { prompt } | Action::Steer { prompt } = action
            && (prompt.is_empty() || !content_valid(prompt))
        {
            return Err(Rejection::Invalid);
        }
        if matches!(action, Action::Submit { .. }) {
            return if self.submitted.contains(id) {
                Err(Rejection::StaleTurn)
            } else {
                Ok(None)
            };
        }
        if matches!(action, Action::Cancel {}) && self.queue.iter().any(|item| item == id) {
            return Ok(None);
        }
        let turn = self
            .running
            .as_ref()
            .filter(|t| t.id == id && !t.cancelling)
            .ok_or(Rejection::StaleTurn)?;
        if let Action::Answer { request_id, answer } = action {
            match (turn.requests.get(request_id), answer) {
                (Some(Request::Approval(_)), Answer::Decision { .. }) => {}
                (Some(Request::Question), Answer::Text { text }) if !text.is_empty() => {}
                (None | Some(Request::Closed), _) => return Err(Rejection::RequestClosed),
                _ => return Err(Rejection::Invalid),
            }
        }
        Ok(None)
    }

    /// Apply only committed events. Returns false for identical redelivery.
    /// Rejection never advances the cursor or changes the projected state.
    pub fn apply(&mut self, frame: &Frame) -> Result<bool, ReplayError> {
        if frame.thread_id != self.thread {
            return Err(ReplayError::WrongThread);
        }
        let Body::Event { journal, record } = &frame.body else {
            return Err(ReplayError::ExpectedEvent);
        };
        if *journal != self.journal {
            return Err(ReplayError::WrongJournal);
        }
        let expected = self.records.len() as u64 + 1;
        if record.seq > expected {
            return Err(ReplayError::Gap { expected });
        }
        if record.seq < expected {
            return if record.seq != 0 && self.records[record.seq as usize - 1] == *record {
                Ok(false)
            } else {
                Err(ReplayError::Conflict)
            };
        }
        let id = &record.turn_id;
        match &record.event {
            Event::CommandAccepted { key, action } => {
                if self
                    .check_action(key, id, action)
                    .map_err(ReplayError::InvalidCommand)?
                    .is_some()
                {
                    return Err(ReplayError::Conflict);
                }
                match action {
                    Action::Submit { .. } => {
                        self.submitted.insert(id.clone());
                        self.queue.push_back(id.clone());
                    }
                    Action::Cancel {} if self.running() != Some(id) => {
                        self.queue.retain(|item| item != id)
                    }
                    Action::Cancel {} => self.active(id)?.cancelling = true,
                    Action::Steer { .. } => {}
                    Action::Answer { request_id, answer } => {
                        self.active(id)?.resolve(
                            request_id,
                            matches!(answer, Answer::Decision { allow: true }),
                        )?;
                    }
                }
                self.keys.insert(key.clone(), self.records.len());
            }
            Event::TurnStarted {} if self.running.is_none() && self.queue.front() == Some(id) => {
                self.queue.pop_front();
                self.running = Some(Turn {
                    id: id.clone(),
                    ..Turn::default()
                });
            }
            Event::TurnEnded { outcome } => {
                let turn = self.active(id)?;
                if !turn.can_end(outcome) {
                    return Err(ReplayError::InvalidTransition);
                }
                self.running = None;
            }
            event => self.active(id)?.apply(event)?,
        }
        self.records.push(record.clone());
        Ok(true)
    }

    fn active(&mut self, id: &str) -> Result<&mut Turn, ReplayError> {
        self.running
            .as_mut()
            .filter(|t| t.id == id)
            .ok_or(ReplayError::InvalidTransition)
    }
}

impl Turn {
    fn resolve(&mut self, id: &str, allow: bool) -> Result<(), ReplayError> {
        let request = self
            .requests
            .get_mut(id)
            .ok_or(ReplayError::InvalidTransition)?;
        match request {
            Request::Closed => return Err(ReplayError::InvalidTransition),
            Request::Question => {}
            Request::Approval(call) => {
                let state = self
                    .calls
                    .get_mut(call)
                    .ok_or(ReplayError::InvalidTransition)?;
                *state = if allow {
                    Call::Ready
                } else {
                    Call::Ended(ToolOutcome::Cancelled)
                };
            }
        }
        *request = Request::Closed;
        Ok(())
    }

    fn can_end(&self, outcome: &TurnOutcome) -> bool {
        if self.calls.values().any(|call| *call == Call::Running) {
            return false;
        }
        match outcome {
            TurnOutcome::Completed {} => {
                !self.cancelling
                    && self.open.is_empty()
                    && self.requests.values().all(|r| matches!(r, Request::Closed))
                    && self.calls.values().all(|call| {
                        matches!(
                            call,
                            Call::Ended(
                                ToolOutcome::Succeeded
                                    | ToolOutcome::Failed
                                    | ToolOutcome::Cancelled
                            )
                        )
                    })
            }
            TurnOutcome::Cancelled {} => self.cancelling,
            TurnOutcome::Failed { message } => !message.is_empty(),
            TurnOutcome::Interrupted {} => true,
        }
    }

    fn apply(&mut self, event: &Event) -> Result<(), ReplayError> {
        match event {
            Event::TextStarted { part_id }
                if !self.cancelling && !part_id.is_empty() && !self.parts.contains_key(part_id) =>
            {
                self.open.insert(part_id.clone());
                self.parts.insert(part_id.clone(), String::new());
            }
            Event::TextDelta { part_id, text }
                if self.open.contains(part_id) && !text.is_empty() =>
            {
                self.parts
                    .get_mut(part_id)
                    .ok_or(ReplayError::InvalidTransition)?
                    .push_str(text);
            }
            Event::TextEnded { part_id } if self.open.remove(part_id) => {}
            Event::Question {
                request_id,
                question,
            } if !self.cancelling
                && !request_id.is_empty()
                && !question.is_empty()
                && !self.requests.contains_key(request_id) =>
            {
                self.requests.insert(request_id.clone(), Request::Question);
            }
            Event::RequestWithdrawn { request_id } => self.resolve(request_id, false)?,
            Event::ToolProposed {
                call_id,
                tool,
                summary,
                approval_id,
            } if !self.cancelling
                && !call_id.is_empty()
                && !tool.is_empty()
                && !summary.is_empty()
                && !self.calls.contains_key(call_id) =>
            {
                let state = if let Some(id) = approval_id {
                    if id.is_empty() || self.requests.contains_key(id) {
                        return Err(ReplayError::InvalidTransition);
                    }
                    self.requests
                        .insert(id.clone(), Request::Approval(call_id.clone()));
                    Call::AwaitingApproval
                } else {
                    Call::Ready
                };
                self.calls.insert(call_id.clone(), state);
            }
            Event::ToolStarted { call_id }
                if !self.cancelling && self.calls.get(call_id) == Some(&Call::Ready) =>
            {
                self.calls.insert(call_id.clone(), Call::Running);
            }
            Event::ToolOutput { call_id, .. }
                if self.calls.get(call_id) == Some(&Call::Running) => {}
            Event::ToolEnded {
                call_id,
                outcome,
                content,
            } if self.calls.get(call_id) == Some(&Call::Running) && content_valid(content) => {
                self.calls.insert(call_id.clone(), Call::Ended(*outcome));
            }
            _ => return Err(ReplayError::InvalidTransition),
        }
        Ok(())
    }
}
