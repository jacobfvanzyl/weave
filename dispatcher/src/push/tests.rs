use std::pin::Pin;
use std::sync::atomic::AtomicU64;
use std::sync::atomic::Ordering;

use p256::SecretKey;
use p256::pkcs8::EncodePrivateKey as _;
use p256::pkcs8::LineEnding;
use weave_host_protocol::dispatcher::PushEnvironment;
use weave_host_protocol::pending::PendingSummary;
use weave_host_protocol::pending::QuestionKind;
use weave_host_protocol::threads::ThreadId;

use super::*;
use crate::Clock;
use crate::Dispatcher;
use crate::DispatcherConfig;
use crate::DispatcherPaths;
use crate::credentials::KdfCost;
use crate::store::Store;

fn data() -> PendingSummary {
    PendingSummary {
        thread_id: ThreadId::new("thread-private"),
        pending_id: "request-private".into(),
        created_at: 0,
        expires_at: None,
        kind: QuestionKind::Permission,
    }
}

fn registration(token: &str) -> RegisterPushRequest {
    RegisterPushRequest {
        topic: TOPIC.to_owned(),
        environment: PushEnvironment::Sandbox,
        token: Some(token.to_owned()),
    }
}

fn seed(store: &Store) -> Result<(), String> {
    store.seed_push();
    store.register_push("d", &registration("ab12"), 0)?;
    store.inbox_snapshot("h", &[data()], 0)
}

fn claim(db: &Store, now: u64) -> Lease {
    db.claim_pushes(now, 1).expect("claim").pop().expect("due")
}

#[test]
fn restart_reclaims_a_lease_and_never_redelivers_an_accepted_item() -> Result<(), String> {
    let dir = tempfile::tempdir().expect("dir");
    let path = dir.path().join("inbox.db");
    let db = Store::open(&path)?;
    seed(&db)?;
    assert!(db.claim_pushes(29_999, 1)?.is_empty());
    let old = claim(&db, 30_000);
    let sending = db.begin_push(&old, true, 30_000)?.expect("sending");
    drop(db);
    let db = Store::open(&path)?;
    assert!(db.claim_pushes(89_999, 1)?.is_empty());
    let lease = claim(&db, 90_000);
    assert!(db.begin_push(&old, true, 90_000)?.is_none());
    db.finish_push(&old, &sending, 90_000, Outcome::Invalid(Some(90_000)))?;
    db.finish_push(&old, &sending, 90_000, Outcome::Accepted)?;
    let target = db.begin_push(&lease, true, 90_000)?.expect("new attempt");
    assert_eq!(target.attempt, 2);
    db.finish_push(&lease, &target, 90_100, Outcome::Accepted)?;
    db.register_push("d", &registration("ab12"), 91_000)?;
    assert_eq!(db.next_push()?, None);
    let item = db.inbox_item(&lease.item)?.expect("still waiting");
    assert_eq!((item.seen_at, item.resolved_at), (None, None));
    db.register_push("d2", &registration("cc12"), 92_000)?;
    let second = claim(&db, 92_000);
    db.mark_inbox_seen(&second.item, 92_001)?;
    assert!(db.begin_push(&second, true, 92_002)?.is_none());
    Ok(())
}

#[test]
fn offline_deferred_without_an_attempt_and_cancellation_wins_after_claim() -> Result<(), String> {
    for action in ["resolve", "revoke", "expire", "unregister"] {
        let temp = tempfile::tempdir().expect("dir");
        let db = Store::open(&temp.path().join("db"))?;
        seed(&db)?;
        let job = claim(&db, 30_000);
        assert!(db.begin_push(&job, false, 30_000)?.is_none());
        let job = claim(&db, 40_000);
        match action {
            "resolve" => db.inbox_snapshot("h", &[], 40_001)?,
            "revoke" => {
                db.remove_device("d")?;
            }
            "expire" => {}
            _ => db.register_push(
                "d",
                &RegisterPushRequest {
                    token: None,
                    ..registration("")
                },
                40_001,
            )?,
        }
        let now = if action == "expire" {
            3_600_000
        } else {
            40_002
        };
        assert!(db.begin_push(&job, true, now)?.is_none());
        assert!(db.claim_pushes(now, 4)?.is_empty());
    }
    Ok(())
}

#[test]
fn late_invalidation_cannot_retire_a_replacement_or_newer_refresh() -> Result<(), String> {
    let temp = tempfile::tempdir().expect("dir");
    let db = Store::open(&temp.path().join("db"))?;
    seed(&db)?;
    let job = claim(&db, 30_000);
    let target = db.begin_push(&job, true, 30_000)?.expect("target");
    db.register_push("d", &registration("bc34"), 30_001)?;
    db.finish_push(&job, &target, 30_002, Outcome::Invalid(Some(30_002)))?;
    let next = claim(&db, 30_003);
    let target = db.begin_push(&next, true, 30_003)?.expect("replacement");
    assert_eq!(target.token, "bc34");
    db.register_push("d", &registration("bc34"), 30_005)?;
    db.finish_push(&next, &target, 30_006, Outcome::Invalid(Some(30_004)))?;
    let retry = claim(&db, 60_006);
    let target = db.begin_push(&retry, true, 60_006)?.expect("refreshed");
    db.finish_push(&retry, &target, 60_007, Outcome::Invalid(Some(60_007)))?;
    assert!(db.next_push()?.is_none());
    Ok(())
}

struct Time(AtomicU64);

impl Clock for Time {
    fn now(&self) -> u64 {
        self.0.load(Ordering::Relaxed)
    }
    fn wait_until(&self, _: u64) -> Pin<Box<dyn Future<Output = ()> + Send + '_>> {
        Box::pin(std::future::pending())
    }
}

#[derive(Default)]
struct Fake(Mutex<Vec<String>>);

impl Sender for Fake {
    fn ready(&self, shared: &Shared, job: &Lease) -> Result<Option<Target>, String> {
        shared
            .store
            .begin_push(job, true, shared.config.clock.now())
    }
    async fn send(&self, item: &str, target: &Target, jwt: &str) -> Outcome {
        assert_eq!(jwt.split('.').count(), 3);
        lock(&self.0).push(item.to_owned());
        match target.attempt {
            1 => Outcome::Retry(5_000), // ambiguous transport failure
            2 => Outcome::Throttled(70_000),
            _ => Outcome::Accepted,
        }
    }
}

#[tokio::test]
async fn a_locked_vault_defers_work_and_retries_reuse_only_the_item_id() -> Result<(), String> {
    let dir = tempfile::tempdir().expect("dir");
    let mut config = DispatcherConfig::new(DispatcherPaths::in_dir(dir.path().to_owned()));
    config.secure_enclave = false;
    config.credential_cost = KdfCost {
        memory_kib: 128,
        passes: 1,
        lanes: 1,
    };
    let clock = Arc::new(Time(AtomicU64::new(30_000)));
    config.clock = clock.clone();
    let dispatcher = Dispatcher::open(config)?;
    dispatcher.stop().await; // drive its batches by hand, never contact Apple
    let shared = &dispatcher.shared;
    seed(&shared.store)?;
    let fake = Fake::default();
    let pass = "isolated passphrase";
    dispatcher
        .unlock_credentials(pass.to_owned(), true)
        .await
        .expect("open");
    let pem = SecretKey::from_slice(&[7; 32])
        .expect("synthetic key")
        .to_pkcs8_pem(LineEnding::LF)
        .expect("pem");
    shared
        .configure_push(ConfigurePushRequest {
            key: Some(PushKey {
                team_id: "TEAM123456".into(),
                key_id: "TEST123456".into(),
                private_key: pem.to_string(),
            }),
        })
        .expect("configure");
    assert!(dispatcher.credentials().expect("named").is_empty());
    assert!(shared.authorization(clock.now()).is_some());
    dispatcher.lock_credentials().expect("locked");
    batch(shared, &fake).await?;
    assert!(lock(&fake.0).is_empty());
    dispatcher
        .unlock_credentials(pass.to_owned(), false)
        .await
        .expect("reopen");
    for now in [40_000, 44_999, 45_000, 114_999, 115_000, 180_000] {
        clock.0.store(now, Ordering::Relaxed);
        batch(shared, &fake).await?;
    }
    let item = shared.store.inbox()?.remove(0);
    assert_eq!(lock(&fake.0).as_slice(), vec![item.id; 3]);
    shared
        .configure_push(ConfigurePushRequest { key: None })
        .expect("disable");
    assert!(shared.authorization(clock.now()).is_none());
    Ok(())
}

#[test]
fn throttle_survives_new_items_and_retries_stop_at_the_attempt_limit() -> Result<(), String> {
    let temp = tempfile::tempdir().expect("dir");
    let db = Store::open(&temp.path().join("db"))?;
    seed(&db)?;
    let job = claim(&db, 30_000);
    let target = db.begin_push(&job, true, 30_000)?.expect("target");
    db.finish_push(&job, &target, 30_001, Outcome::Throttled(90_000))?;
    let mut request = data();
    request.pending_id = "other".into();
    request.created_at = 31_000;
    db.inbox_snapshot("h", &[request], 31_000)?;
    assert!(db.claim_pushes(120_000, 1)?.is_empty());
    for attempt in 1..=5 {
        let now = 120_001 + u64::from(attempt - 1) * 5000;
        let job = claim(&db, now);
        let target = db.begin_push(&job, true, now)?.expect("attempt");
        assert_eq!(target.attempt, attempt);
        db.finish_push(&job, &target, now, Outcome::Retry(5000))?;
    }
    assert!(db.next_push()?.is_none());
    Ok(())
}

#[test]
fn host_deadline_caps_retries_and_excludes_requests_shorter_than_grace() -> Result<(), String> {
    let temp = tempfile::tempdir().expect("dir");
    let db = Store::open(&temp.path().join("db"))?;
    db.seed_push();
    let mut short = data();
    short.expires_at = Some(29_000);
    let mut long = data();
    long.pending_id = "long".into();
    long.expires_at = Some(35_000);
    db.inbox_snapshot("h", &[short, long], 0)?;
    db.register_push("d", &registration("abcd"), 10_000)?;
    let jobs = db.claim_pushes(30_000, 4)?;
    assert_eq!(jobs.len(), 1);
    let target = db.begin_push(&jobs[0], true, 30_000)?.expect("long");
    assert_eq!(target.expires, 35_000);
    db.finish_push(&jobs[0], &target, 30_001, Outcome::Retry(5000))?;
    assert!(db.next_push()?.is_none());
    Ok(())
}
