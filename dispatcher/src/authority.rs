//! Locate the authority responsible for a Thread without starting an agent, copying
//! history or assigning an offline Host's work elsewhere (ADR 0044).

use agent_client_protocol::Error;
use weave_host_protocol::dispatcher::ResolveThreadRequest;
use weave_host_protocol::dispatcher::ThreadAuthority;
use weave_host_protocol::threads::OwnsThreadRequest;
use weave_host_protocol::threads::RUNTIME_V1;
use weave_host_protocol::threads::is_weave_id;

use crate::Shared;
use crate::durable::Socket;
use crate::lock;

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
        // A client grant pins one Thread, independently of its compute Host.
        // It remains a claim during an outage. Never fall back to a second owner.
        let dynamic = self.directory_grant(&thread_id).await?;
        let durable = dynamic.as_ref().or(self.durable_grant(&thread_id)?);
        if let Some(expected) = &host_id
            && durable.is_none_or(|g| &g.route() != expected)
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
            .flatten()
            .chain(durable.map(crate::durable::Grant::route));
        let owner = owners.next().ok_or_else(available)?;
        if owners.next().is_some() {
            return Err(Error::invalid_params().data("Conflicting Thread authorities."));
        }
        if host_id.as_ref().is_some_and(|expected| expected != &owner) {
            return Err(available());
        }
        let socket = match durable {
            Some(grant) => Some(
                grant
                    .client(self.config.reach_timeout)
                    .await
                    .map_err(|_| available())?,
            ),
            None => None,
        };
        Ok((
            ThreadAuthority {
                thread_id,
                host_id: owner,
                runtime_version: durable.map_or(1, |grant| grant.runtime_version),
            },
            socket,
        ))
    }
}
