//! Refresh the seven-day Git credential cache on connected Hosts once a day.
use std::sync::Arc;

use crate::Shared;

const DAY: u64 = 24 * 60 * 60 * 1000;

pub(crate) async fn run(shared: Arc<Shared>) {
    let mut next_sync = None;
    loop {
        if !shared.credentials.is_unlocked() {
            next_sync = None;
            tokio::select! {
                () = shared.credentials_changed.notified() => continue,
                () = shared.stop.cancelled() => return,
            }
        }
        let clock = &shared.config.clock;
        let now = clock.now();
        let due = next_sync.get_or_insert_with(|| now.saturating_add(DAY));
        if now >= *due {
            if shared
                .store
                .projects()
                .is_ok_and(|projects| projects.iter().any(|p| p.git_credential.is_some()))
            {
                shared.sync_credentials();
            }
            *due = now.saturating_add(DAY);
        }
        tokio::select! {
            () = clock.wait_until(*due) => {}
            () = shared.credentials_changed.notified() => {}
            () = shared.stop.cancelled() => return,
        }
    }
}
