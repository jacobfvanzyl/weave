//! Resolve only native Thread IDs. A machine cannot claim a Thread by advertising a capability.
use agent_client_protocol::Error;
use weave_host_protocol::dispatcher::ResolveThreadRequest;
use weave_host_protocol::dispatcher::ThreadAuthority;
use weave_host_protocol::threads::is_weave_id;

use crate::Shared;
use crate::durable::Socket;

impl Shared {
    pub(crate) async fn resolve_thread(
        &self,
        request: ResolveThreadRequest,
    ) -> Result<ThreadAuthority, Error> {
        let (owner, socket) = self.route_thread(request).await?;
        if let Some(mut socket) = socket {
            let _ = socket.close(None).await;
        }
        Ok(owner)
    }

    // An explicit hosts/open can arrive without a preceding threads/resolve.
    // Apply the same conflict checks there, keeping the authenticated socket.
    pub(crate) async fn route_thread(
        &self,
        request: ResolveThreadRequest,
    ) -> Result<(ThreadAuthority, Option<Socket>), Error> {
        let ResolveThreadRequest { thread_id, host_id } = request;
        if !is_weave_id(&thread_id) {
            return Err(Error::invalid_params().data("Choose a native Thread ID"));
        }
        let available = || {
            Error::invalid_params()
                .data("Thread authority unavailable. Check the native directory or grant.")
        };
        let dynamic = self.directory_grant(&thread_id).await?;
        let grant = dynamic
            .as_ref()
            .or(self.durable_grant(&thread_id)?)
            .ok_or_else(available)?;
        let owner = grant.route();
        if host_id.as_ref().is_some_and(|expected| expected != &owner) {
            return Err(available());
        }
        let socket = grant
            .client(self.config.reach_timeout)
            .await
            .map_err(|_| available())?;
        Ok((
            ThreadAuthority {
                thread_id,
                host_id: owner,
                runtime_version: grant.runtime_version,
            },
            Some(socket),
        ))
    }
}
