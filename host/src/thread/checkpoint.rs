//! The small part of an unfinished turn that belongs to the Host. Persist before
//! sending anything that can be lost between the two processes. Only the journal
//! decides which updates and steers clients have already seen.
use std::collections::BTreeMap;
use std::collections::HashSet;
use std::io;
use std::path::Path;
use std::path::PathBuf;

use agent_client_protocol::Error;
use serde::Deserialize;
use serde::Serialize;
use serde_json::Value;
use weave_acp_core::CHECKPOINT;
use weave_acp_core::schema::ContentBlock;
use weave_host_protocol::threads::ThreadId;
use weave_host_protocol::threads::TurnOrigin;

use super::Answer;
use super::PendingRequest;
use super::Steer;
use crate::devices;
use crate::journal;
use crate::journal::Entry;
use crate::journal::Record;

#[derive(Serialize, Deserialize)]
pub(crate) struct Checkpoint {
    #[serde(skip)]
    path: PathBuf,
    turn: String,
    pub(super) cancelled: bool,
    questions: BTreeMap<String, Question>,
    pub(super) steers: BTreeMap<u64, Input>,
    #[serde(skip)]
    pub(super) seen: HashSet<String>,
    #[serde(skip)]
    pub(super) acknowledged: HashSet<u64>,
}

#[derive(Serialize, Deserialize, Clone)]
pub(super) struct Input {
    pub origin: TurnOrigin,
    pub prompt: Vec<ContentBlock>,
}

#[derive(Serialize, Deserialize)]
pub(super) struct Question {
    pub id: String,
    pub created_ms: u64,
    pub answer: Option<Answer>,
    request: Value,
}

fn failed(error: io::Error) -> Error {
    Error::internal_error().data(format!("cannot persist turn checkpoint: {error}"))
}

pub(crate) fn path(dir: &Path, root: &ThreadId) -> PathBuf {
    journal::path_for(dir, root).with_extension("turn")
}

impl Checkpoint {
    pub(super) fn start(dir: Option<&Path>, root: &ThreadId, turn: String) -> Result<Self, Error> {
        let dir = dir.ok_or_else(|| {
            Error::invalid_params().data("turn checkpoints need a journal directory")
        })?;
        let state = Self {
            path: path(dir, root),
            turn,
            cancelled: false,
            questions: BTreeMap::new(),
            steers: BTreeMap::new(),
            seen: HashSet::new(),
            acknowledged: HashSet::new(),
        };
        state.save()?;
        Ok(state)
    }

    pub(crate) fn read(journal: &Path, turn: &str, records: &[Record]) -> io::Result<Self> {
        let path = journal.with_extension("turn");
        let mut state: Self = serde_json::from_reader(std::fs::File::open(&path)?)?;
        if state.turn != turn {
            return Err(io::Error::other("checkpoint belongs to another turn"));
        }
        state.path = path;
        for record in records.iter().rev() {
            match &record.entry {
                Entry::TurnStarted {
                    turn_id: Some(id), ..
                } if id == turn => break,
                Entry::TurnSteered {
                    receipt: Some(tag), ..
                } => {
                    state.acknowledged.insert(*tag);
                }
                Entry::Update { notification } => {
                    if let Some(id) = notification.meta.as_ref().and_then(|m| m.get(CHECKPOINT))
                        && let Some(event) = id["event"].as_str()
                    {
                        state.seen.insert(event.to_owned());
                    }
                }
                _ => {}
            }
        }
        Ok(state)
    }

    pub(super) fn save(&self) -> Result<(), Error> {
        devices::write_private(&self.path, self).map_err(failed)
    }

    pub(super) fn finish(self) {
        if let Err(error) = std::fs::remove_file(self.path) {
            tracing::warn!(%error, "couldn't remove turn checkpoint");
        }
    }

    pub(super) fn steering(&mut self, tag: u64, steer: &Steer) -> Result<(), Error> {
        self.steers.insert(
            tag,
            Input {
                origin: steer.origin.clone(),
                prompt: steer.prompt.clone(),
            },
        );
        self.save()
    }

    pub(super) fn question(
        &mut self,
        request: &PendingRequest,
    ) -> Result<Option<&Question>, Error> {
        let value = match request {
            PendingRequest::Elicitation(r) => serde_json::to_value(&r.request),
            PendingRequest::Permission(r) => serde_json::to_value(&r.request),
            PendingRequest::ClientTool { .. } => return Ok(None),
        }
        .map_err(|_| Error::internal_error())?;
        let Some(key) = value["_meta"][CHECKPOINT]["question"]
            .as_str()
            .map(str::to_owned)
        else {
            return Ok(None);
        };
        if let Some(previous) = self.questions.get(&key) {
            if previous.request != value {
                return Err(Error::invalid_params().data("checkpointed question changed"));
            }
        } else {
            self.questions.insert(
                key.clone(),
                Question {
                    id: format!("p-{}", devices::random_id(16)),
                    created_ms: journal::now_ms(),
                    answer: None,
                    request: value,
                },
            );
            self.save()?;
        }
        Ok(self.questions.get(&key))
    }

    pub(super) fn answer(&mut self, id: &str, answer: &Answer) -> Result<(), Error> {
        if let Some(q) = self.questions.values_mut().find(|q| q.id == id) {
            if q.answer.is_some() {
                return Err(weave_host_protocol::errors::already_resolved());
            }
            q.answer = Some(answer.clone());
            if let Err(error) = self.save() {
                if let Some(q) = self.questions.values_mut().find(|q| q.id == id) {
                    q.answer = None;
                }
                return Err(error);
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use weave_acp_core::schema::CreateElicitationResponse;
    use weave_acp_core::schema::ElicitationAction;

    #[test]
    fn an_answer_is_retained_even_if_the_adapter_did_not_receive_it() {
        let dir = tempfile::tempdir().expect("dir");
        let id = ThreadId::new("root");
        let journal = journal::path_for(dir.path(), &id);
        let mut state = Checkpoint::start(Some(dir.path()), &id, "turn".into()).expect("start");
        state.questions.insert(
            "question".into(),
            Question {
                id: "pending".into(),
                created_ms: 12,
                request: Value::Null,
                answer: None,
            },
        );
        let answer =
            Answer::Elicitation(CreateElicitationResponse::new(ElicitationAction::Decline));
        state.answer("pending", &answer).expect("first answer");
        drop(state);

        assert!(Checkpoint::read(&journal, "other turn", &[]).is_err());
        let mut state = Checkpoint::read(&journal, "turn", &[]).expect("recover");
        assert!(
            state
                .answer("pending", &super::super::fallback(None))
                .is_err()
        );
        assert!(matches!(
            state.questions["question"].answer.as_ref(),
            Some(Answer::Elicitation(r)) if r.action == ElicitationAction::Decline
        ));
        state.finish();
        assert!(!path(dir.path(), &id).exists());
    }
}
