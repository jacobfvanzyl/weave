//! The person's credentials (ADR 0036, WVE-239): a passphrase set once, values that are read
//! only while unlocked and never answered to a client, a restart that locks, and a database
//! that gives up nothing.

#![allow(clippy::expect_used)]

mod common;

use pretty_assertions::assert_eq;
use weave_dispatcher::Dispatcher;
use weave_host_protocol::dispatcher::CREDENTIALS_FEATURE;
use weave_host_protocol::dispatcher::CredentialKind;
use weave_host_protocol::dispatcher::CredentialsState;
use weave_host_protocol::dispatcher::CredentialsStatusRequest;
use weave_host_protocol::dispatcher::ListCredentialsRequest;
use weave_host_protocol::dispatcher::LockCredentialsRequest;
use weave_host_protocol::dispatcher::RemoveCredentialRequest;
use weave_host_protocol::dispatcher::SetCredentialRequest;
use weave_host_protocol::dispatcher::UnlockCredentialsRequest;
use weave_host_protocol::errors;

use crate::common::ask;
use crate::common::dispatcher_config;
use crate::common::start;

const PASSPHRASE: &str = "correct horse battery staple";
const TOKEN: &str = "ghp_a-token-nobody-should-ever-read-back";

fn value(dispatcher: &Dispatcher, name: &str) -> Option<(CredentialKind, String)> {
    dispatcher
        .credential_value(name)
        .expect("readable")
        .map(|(kind, value)| (kind, value.to_string()))
}

#[tokio::test(flavor = "multi_thread")]
async fn credentials_are_read_only_while_unlocked() {
    let dir = tempfile::tempdir().expect("tempdir");
    let (dispatcher, serving) = start(dir.path());

    // Nothing is kept before a passphrase is set.
    let status = dispatcher.credentials_status().expect("status");
    assert_eq!((status.state, status.count), (CredentialsState::Unset, 0));
    let refused = dispatcher
        .set_credential("git", CredentialKind::Token, None, TOKEN)
        .expect_err("locked");
    assert!(
        errors::is(&refused, errors::CREDENTIALS_LOCKED),
        "{refused}"
    );
    let refused = dispatcher
        .unlock_credentials(PASSPHRASE.to_owned(), false)
        .await
        .expect_err("no passphrase yet");
    assert!(
        errors::is(&refused, errors::CREDENTIALS_LOCKED),
        "{refused}"
    );
    let refused = dispatcher
        .unlock_credentials("too short".to_owned(), true)
        .await
        .expect_err("a short passphrase");
    assert!(refused.message.contains("at least 12"), "{refused}");

    let status = dispatcher
        .unlock_credentials(PASSPHRASE.to_owned(), true)
        .await
        .expect("set");
    assert_eq!(status.state, CredentialsState::Unlocked);
    let refused = dispatcher
        .unlock_credentials("another passphrase entirely".to_owned(), true)
        .await
        .expect_err("it has one");
    assert!(refused.message.contains("already"), "{refused}");

    let kept = dispatcher
        .set_credential("git", CredentialKind::Token, None, TOKEN)
        .expect("kept");
    assert_eq!(
        (kept.name.as_str(), kept.kind),
        ("git", CredentialKind::Token)
    );
    assert_eq!(
        value(&dispatcher, "git"),
        Some((CredentialKind::Token, TOKEN.to_owned()))
    );
    assert_eq!(value(&dispatcher, "none"), None);

    // Replacing keeps when it was first kept.
    dispatcher
        .set_credential("git", CredentialKind::SignIn, Some("retired"), "unused")
        .expect_err("agent sign-ins retired");
    let replaced = dispatcher
        .set_credential("git", CredentialKind::Token, None, "new token")
        .expect("replaced");
    assert_eq!(replaced.created_at, kept.created_at);
    assert_eq!(
        value(&dispatcher, "git"),
        Some((CredentialKind::Token, "new token".to_owned()))
    );

    // Locked: named and removable, not readable or settable.
    let status = dispatcher.lock_credentials().expect("locked");
    assert_eq!((status.state, status.count), (CredentialsState::Locked, 1));
    let refused = dispatcher.credential_value("git").expect_err("locked");
    assert!(
        errors::is(&refused, errors::CREDENTIALS_LOCKED),
        "{refused}"
    );
    let refused = dispatcher
        .set_credential("other", CredentialKind::Token, None, TOKEN)
        .expect_err("locked");
    assert!(
        errors::is(&refused, errors::CREDENTIALS_LOCKED),
        "{refused}"
    );
    assert_eq!(
        dispatcher
            .credentials()
            .expect("listed")
            .into_iter()
            .map(|credential| credential.name)
            .collect::<Vec<_>>(),
        vec!["git"]
    );

    let refused = dispatcher
        .unlock_credentials("not the passphrase at all".to_owned(), false)
        .await
        .expect_err("a wrong passphrase");
    assert!(errors::is(&refused, errors::UNAUTHENTICATED), "{refused}");
    assert_eq!(
        dispatcher.credentials_status().expect("status").state,
        CredentialsState::Locked
    );
    dispatcher
        .unlock_credentials(PASSPHRASE.to_owned(), false)
        .await
        .expect("unlocked");
    assert_eq!(
        value(&dispatcher, "git"),
        Some((CredentialKind::Token, "new token".to_owned()))
    );

    dispatcher.remove_credential("git").expect("removed");
    let refused = dispatcher.remove_credential("git").expect_err("gone");
    assert!(refused.message.contains("no credential"), "{refused}");
    dispatcher.stop().await;
    serving.abort();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_restart_locks_and_the_database_gives_up_nothing() {
    let dir = tempfile::tempdir().expect("tempdir");
    let (dispatcher, serving) = start(dir.path());
    dispatcher
        .unlock_credentials(PASSPHRASE.to_owned(), true)
        .await
        .expect("set");
    dispatcher
        .set_credential("git", CredentialKind::Token, None, TOKEN)
        .expect("kept");
    dispatcher.stop().await;
    serving.abort();
    let _ = serving.await;

    // Neither the value nor the passphrase is anywhere the Dispatcher wrote.
    let kept = dispatcher_config(dir.path()).paths.dir;
    for entry in std::fs::read_dir(&kept).expect("its directory") {
        let path = entry.expect("an entry").path();
        if !path.is_file() {
            continue;
        }
        let bytes = std::fs::read(&path).expect("read");
        for secret in [TOKEN, PASSPHRASE] {
            assert!(
                !bytes
                    .windows(secret.len())
                    .any(|window| window == secret.as_bytes()),
                "{} holds a secret in the clear",
                path.display()
            );
        }
    }

    let (dispatcher, serving) = start(dir.path());
    let status = dispatcher.credentials_status().expect("status");
    assert_eq!((status.state, status.count), (CredentialsState::Locked, 1));
    dispatcher
        .unlock_credentials(PASSPHRASE.to_owned(), false)
        .await
        .expect("unlocked");
    assert_eq!(
        value(&dispatcher, "git"),
        Some((CredentialKind::Token, TOKEN.to_owned()))
    );
    dispatcher.stop().await;
    serving.abort();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_value_moved_to_another_name_does_not_open() {
    let dir = tempfile::tempdir().expect("tempdir");
    let (dispatcher, serving) = start(dir.path());
    dispatcher
        .unlock_credentials(PASSPHRASE.to_owned(), true)
        .await
        .expect("set");
    dispatcher
        .set_credential("work", CredentialKind::Token, None, "the work token")
        .expect("kept");
    dispatcher
        .set_credential(
            "personal",
            CredentialKind::Token,
            None,
            "the personal token",
        )
        .expect("kept");

    // Someone with the database swaps one credential's sealed value for another's.
    let database = rusqlite::Connection::open(dispatcher_config(dir.path()).paths.database())
        .expect("the database");
    database
        .execute(
            "UPDATE credentials SET (nonce, sealed) =
                 (SELECT nonce, sealed FROM credentials WHERE name = 'work')
             WHERE name = 'personal'",
            [],
        )
        .expect("swapped");

    let refused = dispatcher.credential_value("personal").expect_err("moved");
    assert!(refused.message.contains("doesn't open"), "{refused}");
    assert_eq!(
        value(&dispatcher, "work"),
        Some((CredentialKind::Token, "the work token".to_owned()))
    );
    dispatcher.stop().await;
    serving.abort();
}

#[tokio::test(flavor = "multi_thread")]
async fn the_api_manages_credentials_and_never_answers_a_value() {
    let dir = tempfile::tempdir().expect("tempdir");
    let (dispatcher, serving) = start(dir.path());
    let client = ask(dir.path()).await;
    assert!(client.hello().offers(CREDENTIALS_FEATURE));

    let status = client
        .send(CredentialsStatusRequest {})
        .await
        .expect("status");
    assert_eq!(status.state, CredentialsState::Unset);
    let status = client
        .send(UnlockCredentialsRequest {
            remember_until_reboot: false,
            passphrase: PASSPHRASE.to_owned(),
            create: true,
        })
        .await
        .expect("set");
    assert_eq!(status.state, CredentialsState::Unlocked);

    let kept = client
        .send(SetCredentialRequest {
            name: "git".to_owned(),
            kind: CredentialKind::Token,
            value: TOKEN.to_owned(),
            agent: None,
        })
        .await
        .expect("kept");
    let listed = client
        .send(ListCredentialsRequest {})
        .await
        .expect("listed");
    assert_eq!(listed.credentials, vec![kept.credential.clone()]);
    for answer in [
        serde_json::to_string(&kept).expect("json"),
        serde_json::to_string(&listed).expect("json"),
    ] {
        assert!(!answer.contains(TOKEN), "{answer}");
    }
    // The Dispatcher itself reads what the client set.
    assert_eq!(
        value(&dispatcher, "git"),
        Some((CredentialKind::Token, TOKEN.to_owned()))
    );

    let status = client
        .send(LockCredentialsRequest {})
        .await
        .expect("locked");
    assert_eq!((status.state, status.count), (CredentialsState::Locked, 1));
    let refused = client
        .send(UnlockCredentialsRequest {
            remember_until_reboot: false,
            passphrase: "not the passphrase at all".to_owned(),
            create: false,
        })
        .await
        .expect_err("a wrong passphrase");
    assert!(errors::is(&refused, errors::UNAUTHENTICATED), "{refused}");
    client
        .send(RemoveCredentialRequest {
            name: "git".to_owned(),
        })
        .await
        .expect("removed while locked");
    assert_eq!(dispatcher.credentials().expect("listed"), Vec::new());

    client.shutdown().await;
    dispatcher.stop().await;
    serving.abort();
}

#[test]
fn a_request_with_a_secret_prints_without_it() {
    let unlock = format!(
        "{:?}",
        UnlockCredentialsRequest {
            remember_until_reboot: false,
            passphrase: PASSPHRASE.to_owned(),
            create: false,
        }
    );
    let set = format!(
        "{:?}",
        SetCredentialRequest {
            name: "git".to_owned(),
            kind: CredentialKind::Token,
            value: TOKEN.to_owned(),
            agent: None,
        }
    );
    assert!(!unlock.contains(PASSPHRASE), "{unlock}");
    assert!(!set.contains(TOKEN), "{set}");
    assert!(set.contains("git"), "{set}");
}

/// Wait until `seen` holds, as a Host takes what the Dispatcher sends it a moment later.
async fn until(what: &str, seen: impl Fn() -> bool) {
    tokio::time::timeout(crate::common::WAIT, async {
        while !seen() {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("{what} in time"));
}

mod renewal {

    use std::future::Future;
    use std::pin::Pin;
    use std::sync::Arc;

    use pretty_assertions::assert_eq;

    use tokio::sync::watch;
    use weave_dispatcher::Clock;
    use weave_dispatcher::Dispatcher;

    use weave_dispatcher::socket;
    use weave_host_protocol::dispatcher::CredentialKind;

    use super::PASSPHRASE;

    use super::until;

    use crate::common::World;

    use crate::common::dispatcher_config_with;
    use crate::common::host_until;

    struct TestClock {
        time: watch::Sender<u64>,
    }

    impl TestClock {
        fn new(now: u64) -> Arc<Self> {
            Arc::new(Self {
                time: watch::Sender::new(now),
            })
        }

        fn advance(&self, delta_ms: u64) {
            let next = *self.time.borrow() + delta_ms;
            self.time.send_replace(next);
        }
    }

    impl Clock for TestClock {
        fn now(&self) -> u64 {
            *self.time.borrow()
        }

        fn wait_until(&self, at: u64) -> Pin<Box<dyn Future<Output = ()> + Send + '_>> {
            let mut time = self.time.subscribe();
            Box::pin(async move {
                let _ = time.wait_for(|now| *now >= at).await;
            })
        }
    }

    fn start_with_clock(
        dir: &std::path::Path,
        clock: Arc<dyn Clock>,
    ) -> (Dispatcher, tokio::task::JoinHandle<()>) {
        let config = dispatcher_config_with(dir, clock);
        let listening = socket::listen(&config.paths).expect("socket");
        let dispatcher = Dispatcher::open(config).expect("opened");
        let serving = dispatcher.clone();
        let task = tokio::spawn(async move { serving.serve(listening.listener).await });
        (dispatcher, task)
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn git_credentials_follow_each_hosts_projects_and_remotes() {
        use weave_host_protocol::dispatcher::AddProjectRequest;
        use weave_host_protocol::dispatcher::NewLocation;
        use weave_host_protocol::dispatcher::ProjectKind;
        use weave_host_protocol::dispatcher::UpdateProjectRequest;

        let t0 = 2_000_000_000_000u64;
        let clock = TestClock::new(t0);

        let studio = World::new().await;
        let mini = World::new().await;
        let dir = tempfile::tempdir().expect("tempdir");
        let (dispatcher, serving) =
            start_with_clock(dir.path(), Arc::clone(&clock) as Arc<dyn Clock>);
        studio.join(&dispatcher, dir.path(), "studio").await;
        mini.join(&dispatcher, dir.path(), "mini").await;
        let studio_id = studio.host_id().await;
        let mini_id = mini.host_id().await;
        host_until(&dispatcher, &studio_id, |host| host.connected).await;
        host_until(&dispatcher, &mini_id, |host| host.connected).await;

        dispatcher
            .unlock_credentials(PASSPHRASE.to_owned(), true)
            .await
            .expect("unlocked");
        dispatcher
            .set_credential("personal-git", CredentialKind::Token, None, "ghp_personal")
            .expect("personal token");
        dispatcher
            .set_credential("work-git", CredentialKind::Token, None, "ghp_work")
            .expect("work token");

        // Personal project on both studio and mini; work project on studio only.
        dispatcher
            .add_project(AddProjectRequest {
                name: "odin".to_owned(),
                location: NewLocation {
                    host_id: studio_id.clone(),
                    path: "/code/odin".into(),
                    kind: ProjectKind::Git,
                    remote: Some("github.com/j/odin".to_owned()),
                },
                git_credential: Some("personal-git".to_owned()),
            })
            .expect("odin");
        dispatcher
            .update_project(UpdateProjectRequest {
                project: "odin".to_owned(),
                name: None,
                remove_host: None,
                add: Some(NewLocation {
                    host_id: mini_id.clone(),
                    path: "/home/j/odin".into(),
                    kind: ProjectKind::Git,
                    remote: Some("github.com/j/odin".to_owned()),
                }),
                git_credential: None,
            })
            .expect("odin on mini");
        dispatcher
            .add_project(AddProjectRequest {
                name: "portal".to_owned(),
                location: NewLocation {
                    host_id: studio_id.clone(),
                    path: "/work/portal".into(),
                    kind: ProjectKind::Git,
                    remote: Some("github.com/acme/portal".to_owned()),
                },
                git_credential: Some("work-git".to_owned()),
            })
            .expect("portal");

        until("studio holds both git credentials", || {
            studio
                .daemon
                .git_credential_at("github.com", "j/odin", t0 + 1)
                == Some(("x-access-token".to_owned(), "ghp_personal".to_owned()))
                && studio
                    .daemon
                    .git_credential_at("github.com", "acme/portal", t0 + 1)
                    == Some(("x-access-token".to_owned(), "ghp_work".to_owned()))
        })
        .await;
        until("mini holds only personal-git", || {
            mini.daemon
                .git_credential_at("github.com", "j/odin", t0 + 1)
                == Some(("x-access-token".to_owned(), "ghp_personal".to_owned()))
        })
        .await;
        // Mini NEVER receives work-git, and neither Host answers for an unrelated repo.
        assert_eq!(
            mini.daemon
                .git_credential_at("github.com", "acme/portal", t0 + 1),
            None
        );
        assert_eq!(
            studio
                .daemon
                .git_credential_at("github.com", "j/unrelated", t0 + 1),
            None
        );

        // Removing mini's location drops personal-git from mini while studio keeps it.
        dispatcher
            .update_project(UpdateProjectRequest {
                project: "odin".to_owned(),
                name: None,
                remove_host: Some("mini".to_owned()),
                add: None,
                git_credential: None,
            })
            .expect("removed mini");
        until("mini dropped personal-git", || {
            mini.daemon
                .git_credential_at("github.com", "j/odin", t0 + 1)
                .is_none()
        })
        .await;
        assert_eq!(
            studio
                .daemon
                .git_credential_at("github.com", "j/odin", t0 + 1),
            Some(("x-access-token".to_owned(), "ghp_personal".to_owned()))
        );

        // Detaching work-git from portal drops it from studio.
        dispatcher
            .update_project(UpdateProjectRequest {
                project: "portal".to_owned(),
                name: None,
                remove_host: None,
                add: None,
                git_credential: Some(None),
            })
            .expect("cleared work-git");
        until("studio dropped work-git", || {
            studio
                .daemon
                .git_credential_at("github.com", "acme/portal", t0 + 1)
                .is_none()
        })
        .await;

        // Re-attaching work-git and removing the credential drops it and clears the Project.
        dispatcher
            .update_project(UpdateProjectRequest {
                project: "portal".to_owned(),
                name: None,
                remove_host: None,
                add: None,
                git_credential: Some(Some("work-git".to_owned())),
            })
            .expect("re-attached");
        until("studio re-received work-git", || {
            studio
                .daemon
                .git_credential_at("github.com", "acme/portal", t0 + 1)
                == Some(("x-access-token".to_owned(), "ghp_work".to_owned()))
        })
        .await;
        dispatcher.remove_credential("work-git").expect("removed");
        until("studio dropped removed work-git", || {
            studio
                .daemon
                .git_credential_at("github.com", "acme/portal", t0 + 1)
                .is_none()
        })
        .await;
        let portal = dispatcher
            .projects()
            .expect("projects")
            .into_iter()
            .find(|p| p.name == "portal")
            .expect("portal");
        assert_eq!(portal.git_credential, None);

        dispatcher.stop().await;
        serving.abort();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn git_credentials_expire_after_seven_days_and_refresh_daily_while_connected() {
        use weave_host_protocol::dispatcher::AddProjectRequest;
        use weave_host_protocol::dispatcher::NewLocation;
        use weave_host_protocol::dispatcher::ProjectKind;

        const DAY: u64 = 24 * 60 * 60 * 1000;
        let t0 = 2_000_000_000_000u64;
        let clock = TestClock::new(t0);

        let studio = World::new().await;
        let dir = tempfile::tempdir().expect("tempdir");
        let (dispatcher, serving) =
            start_with_clock(dir.path(), Arc::clone(&clock) as Arc<dyn Clock>);
        studio.join(&dispatcher, dir.path(), "studio").await;
        let studio_id = studio.host_id().await;
        host_until(&dispatcher, &studio_id, |host| host.connected).await;

        dispatcher
            .unlock_credentials(PASSPHRASE.to_owned(), true)
            .await
            .expect("unlocked");
        dispatcher
            .set_credential("personal-git", CredentialKind::Token, None, "ghp_personal")
            .expect("token");
        dispatcher
            .add_project(AddProjectRequest {
                name: "odin".to_owned(),
                location: NewLocation {
                    host_id: studio_id,
                    path: "/code/odin".into(),
                    kind: ProjectKind::Git,
                    remote: Some("github.com/j/odin".to_owned()),
                },
                git_credential: Some("personal-git".to_owned()),
            })
            .expect("odin");

        until("studio holds personal-git with 7-day expiry", || {
            studio
                .daemon
                .git_credential_at("github.com", "j/odin", t0 + 7 * DAY - 1)
                == Some(("x-access-token".to_owned(), "ghp_personal".to_owned()))
        })
        .await;
        // Without a refresh, it expires right at t0 + 7d.
        assert_eq!(
            studio
                .daemon
                .git_credential_at("github.com", "j/odin", t0 + 7 * DAY),
            None
        );

        // Advancing 24h triggers the Dispatcher's daily refresh while connected and unlocked,
        // extending the Host's cache expiry to t0 + 8d.
        clock.advance(DAY);
        until("daily refresh extended cache past t0 + 7d", || {
            studio
                .daemon
                .git_credential_at("github.com", "j/odin", t0 + 7 * DAY)
                == Some(("x-access-token".to_owned(), "ghp_personal".to_owned()))
        })
        .await;
        assert_eq!(
            studio
                .daemon
                .git_credential_at("github.com", "j/odin", t0 + 8 * DAY),
            None
        );

        dispatcher.stop().await;
        serving.abort();
    }
}
