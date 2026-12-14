//! Locate the Host responsible for a Thread without starting an agent, copying
//! history or assigning an offline Host's work elsewhere (ADR 0044).

use agent_client_protocol::Error;
use weave_host_protocol::dispatcher::ResolveThreadRequest;
use weave_host_protocol::dispatcher::ThreadAuthority;
use weave_host_protocol::threads::OwnsThreadRequest;
use weave_host_protocol::threads::RUNTIME_V1;
use weave_host_protocol::threads::is_weave_id;

use crate::Shared;
use crate::lock;

impl Shared {
    pub(crate) async fn resolve_thread(
        &self,
        request: ResolveThreadRequest,
    ) -> Result<ThreadAuthority, Error> {
        let ResolveThreadRequest { thread_id, host_id } = request;
        let global = is_weave_id(&thread_id);
        if !global && host_id.is_none() {
            return Err(Error::invalid_params().data("A legacy Thread needs its original Host ID."));
        }
        // Never match a Host by a mutable display name. For a global id, even
        // a stored hint must not hide conflicting claims.
        let candidates: Vec<_> = lock(&self.links)
            .iter()
            .filter(|(id, _)| global || host_id.as_ref() == Some(*id))
            .filter_map(|(id, link)| {
                let handle = link.handle()?;
                handle
                    .hello()
                    .features
                    .iter()
                    .any(|f| f == RUNTIME_V1)
                    .then(|| (id.clone(), handle))
            })
            .collect();
        let available = || {
            Error::invalid_params().data(
                "Thread authority unavailable. Check the owning Host and its runtime version.",
            )
        };
        if let Some(expected) = &host_id
            && !candidates.iter().any(|(id, _)| id == expected)
        {
            return Err(available());
        }
        // A watch is neither complete (blank and pruned Threads) nor current
        // enough to rule out a second claim. Ask in parallel, without waking agents.
        let checks = candidates.into_iter().map(|(id, handle)| {
            let check = OwnsThreadRequest {
                thread_id: thread_id.clone(),
            };
            async move {
                let result =
                    tokio::time::timeout(self.config.reach_timeout, handle.send(check)).await;
                match result {
                    Ok(Ok(response)) => Ok(response.owns.then_some(id)),
                    _ => Err(available()),
                }
            }
        });
        let mut owners = futures::future::try_join_all(checks)
            .await?
            .into_iter()
            .flatten();
        let owner = owners.next().ok_or_else(available)?;
        if owners.next().is_some() {
            return Err(Error::invalid_params().data("Conflicting Thread authorities."));
        }
        if host_id.as_ref().is_some_and(|expected| expected != &owner) {
            return Err(available());
        }
        Ok(ThreadAuthority {
            thread_id,
            host_id: owner,
            runtime_version: 1,
        })
    }
}
