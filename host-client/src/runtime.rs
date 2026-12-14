//! The version-one Thread runtime contract (WVE-290). Bind once to a resolved
//! authority and opaque root id. A runtime never needs a provider session id.
//! The calling client consumes the connection's ordered Thread events after
//! the attach answer, honoring replay.reset and recording each journal position.

use agent_client_protocol::Error;
use agent_client_protocol::v1::schema::ContentBlock;
use weave_host_protocol::Empty;
use weave_host_protocol::pending::AnswerPendingRequest;
use weave_host_protocol::queue::AddQueuedRequest;
use weave_host_protocol::queue::AddQueuedResponse;
use weave_host_protocol::queue::QueuedId;
use weave_host_protocol::queue::RemoveQueuedRequest;
use weave_host_protocol::queue::RemoveQueuedResponse;
use weave_host_protocol::queue::ResumeQueueRequest;
use weave_host_protocol::threads::AttachThreadRequest;
use weave_host_protocol::threads::AttachThreadResponse;
use weave_host_protocol::threads::JournalPosition;
use weave_host_protocol::threads::ThreadId;
use weave_host_protocol::turns::CancelTurnRequest;
use weave_host_protocol::turns::StartTurnRequest;
use weave_host_protocol::turns::StartTurnResponse;
use weave_host_protocol::turns::SteerTurnRequest;
use weave_host_protocol::turns::SteerTurnResponse;

use crate::HostHandle;

/// Observation never wakes a closed Thread. Recovery may reopen the recorded
/// conversation, but must fail if that conversation cannot be recovered.
pub trait ThreadRuntime: Sync {
    fn observe(
        &self,
        after: Option<JournalPosition>,
    ) -> impl Future<Output = Result<AttachThreadResponse, Error>> + Send;
    fn recover(
        &self,
        after: Option<JournalPosition>,
    ) -> impl Future<Output = Result<AttachThreadResponse, Error>> + Send;
    fn prompt(
        &self,
        prompt: Vec<ContentBlock>,
        key: Option<String>,
    ) -> impl Future<Output = Result<StartTurnResponse, Error>> + Send;
    fn steer(
        &self,
        prompt: Vec<ContentBlock>,
    ) -> impl Future<Output = Result<SteerTurnResponse, Error>> + Send;
    fn cancel(&self) -> impl Future<Output = Result<Empty, Error>> + Send;
    fn enqueue(
        &self,
        prompt: Vec<ContentBlock>,
        key: Option<String>,
    ) -> impl Future<Output = Result<AddQueuedResponse, Error>> + Send;
    fn remove(
        &self,
        queued_id: QueuedId,
    ) -> impl Future<Output = Result<RemoveQueuedResponse, Error>> + Send;
    fn resume_queue(&self) -> impl Future<Output = Result<Empty, Error>> + Send;
    fn answer(
        &self,
        answer: AnswerPendingRequest,
    ) -> impl Future<Output = Result<Empty, Error>> + Send;
}

pub struct HostThread<'a> {
    host: &'a HostHandle,
    id: ThreadId,
}

impl HostHandle {
    /// Also works directly on a local socket, without a Dispatcher.
    pub fn thread(&self, id: ThreadId) -> HostThread<'_> {
        HostThread { host: self, id }
    }
}

impl HostThread<'_> {
    async fn attach(
        &self,
        after: Option<JournalPosition>,
        observe: bool,
    ) -> Result<AttachThreadResponse, Error> {
        self.host
            .send(AttachThreadRequest {
                thread_id: self.id.clone(),
                after,
                agent_id: None,
                cwd: None,
                trace: false,
                observe,
            })
            .await
    }
}

impl ThreadRuntime for HostThread<'_> {
    async fn observe(&self, after: Option<JournalPosition>) -> Result<AttachThreadResponse, Error> {
        self.attach(after, true).await
    }

    async fn recover(&self, after: Option<JournalPosition>) -> Result<AttachThreadResponse, Error> {
        self.attach(after, false).await
    }

    async fn prompt(
        &self,
        prompt: Vec<ContentBlock>,
        key: Option<String>,
    ) -> Result<StartTurnResponse, Error> {
        self.host
            .send(StartTurnRequest {
                thread_id: self.id.clone(),
                prompt,
                key,
            })
            .await
    }

    async fn steer(&self, prompt: Vec<ContentBlock>) -> Result<SteerTurnResponse, Error> {
        self.host
            .send(SteerTurnRequest {
                thread_id: self.id.clone(),
                prompt,
                caller: None,
                origin: None,
            })
            .await
    }

    async fn cancel(&self) -> Result<Empty, Error> {
        self.host
            .send(CancelTurnRequest {
                thread_id: self.id.clone(),
            })
            .await
    }

    async fn enqueue(
        &self,
        prompt: Vec<ContentBlock>,
        key: Option<String>,
    ) -> Result<AddQueuedResponse, Error> {
        self.host
            .send(AddQueuedRequest {
                thread_id: self.id.clone(),
                prompt,
                key,
                caller: None,
                origin: None,
            })
            .await
    }

    async fn remove(&self, queued_id: QueuedId) -> Result<RemoveQueuedResponse, Error> {
        self.host
            .send(RemoveQueuedRequest {
                thread_id: self.id.clone(),
                queued_id,
            })
            .await
    }

    async fn resume_queue(&self) -> Result<Empty, Error> {
        self.host
            .send(ResumeQueueRequest {
                thread_id: self.id.clone(),
            })
            .await
    }

    async fn answer(&self, answer: AnswerPendingRequest) -> Result<Empty, Error> {
        if answer.thread_id != self.id {
            return Err(Error::invalid_params().data("The answer belongs to a different Thread."));
        }
        self.host.send(answer).await
    }
}
