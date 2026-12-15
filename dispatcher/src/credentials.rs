//! The person's credentials (ADR 0036, WVE-239): what lets their agents and git act as them,
//! kept encrypted in the Dispatcher's database and read only while it is unlocked.
//!
//! Each value is sealed with XChaCha20-Poly1305 under a random data key, bound to the
//! credential's name and kind so a row can't be passed off as another. The data key is itself
//! sealed under a key Argon2id makes from the person's passphrase, so the passphrase could be
//! changed without sealing every value again. The passphrase and the data key are never
//! written down: the Dispatcher holds the data key in memory from `credentials/unlock` until it
//! stops or `credentials/lock`. See `restart` for the systemd opt-in. A stolen database gives up names, kinds, expiry times and
//! renewal errors and nothing else. Names and kinds are plain, so listing and removing work
//! while locked.

mod restart;
pub use restart::RestartStore;

use std::sync::Mutex;

use agent_client_protocol::Error;
use argon2::Algorithm;
use argon2::Argon2;
use argon2::Params;
use argon2::Version;
use chacha20poly1305::KeyInit as _;
use chacha20poly1305::XChaCha20Poly1305;
use chacha20poly1305::aead::Aead as _;
use chacha20poly1305::aead::Payload;
use weave_host_protocol::Timestamp;
use weave_host_protocol::credentials::CredentialUse;
use weave_host_protocol::credentials::HeldCredential;
use weave_host_protocol::dispatcher::Credential;
use weave_host_protocol::dispatcher::CredentialKind;
use weave_host_protocol::dispatcher::CredentialsState;
use weave_host_protocol::dispatcher::CredentialsStatus;
use weave_host_protocol::dispatcher::ProjectKind;
use weave_host_protocol::errors;
use zeroize::Zeroizing;

use crate::internal;
use crate::invalid;
use crate::lock;
use crate::signins;
use crate::store::Store;
use crate::store::credentials::SealedKey;
use crate::store::push::SealedProvider;

/// The fewest characters a new passphrase may have.
pub const SHORTEST_PASSPHRASE: usize = 12;
/// How long a Host may hold a cached git token before the Dispatcher has to refresh it
/// (ADR 0036): 7 days. Connected Hosts receive a fresh copy daily while unlocked.
pub(crate) const GIT_CACHE_LIFETIME_MS: u64 = 7 * 24 * 60 * 60 * 1000;
/// Username sent to git's credential helper for PATs (works on GitHub, GitLab, Gitea/Forgejo).
const GIT_USERNAME: &str = "x-access-token";
/// The longest a credential's name may be, and its value: a sign-in file is a few kilobytes.
const LONGEST_NAME: usize = 100;
const LONGEST_VALUE: usize = 256 * 1024;

const KEY_LENGTH: usize = 32;
const NONCE_LENGTH: usize = 24;
const SALT_LENGTH: usize = 16;

pub(crate) type Key = Zeroizing<[u8; KEY_LENGTH]>;

/// What Argon2id costs: the memory in kibibytes, the passes over it, and the lanes. Kept with
/// the sealed key, so a Dispatcher that raises its own later still opens what it sealed before.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct KdfCost {
    pub memory_kib: u32,
    pub passes: u32,
    pub lanes: u32,
}

impl Default for KdfCost {
    /// OWASP's second Argon2id recommendation: 64 MiB, three passes, one lane.
    fn default() -> Self {
        Self {
            memory_kib: 64 * 1024,
            passes: 3,
            lanes: 1,
        }
    }
}

/// The data key, while the Dispatcher is unlocked.
pub(crate) struct Credentials {
    access: Mutex<Access>,
}

struct Access {
    key: Option<Key>,
    restart: Option<RestartStore>,
    generation: u64,
}

fn unseal_key(wrapping: &Key, sealed: &SealedKey) -> Option<Key> {
    let bytes = opened(wrapping, &sealed.nonce, &sealed.sealed, KEY_BINDING)?;
    Some(Zeroizing::new(bytes.as_slice().try_into().ok()?))
}

/// A sign-in opened for renewal: holds a clone of the data key so a rotated refresh token can
/// still be sealed back into SQLite even if the person locks the Dispatcher mid-flight.
pub(crate) struct OpenedSignIn {
    pub(crate) key: Key,
    pub(crate) agent: String,
    pub(crate) value: Zeroizing<String>,
    pub(crate) updated_at: Timestamp,
}

fn random<const N: usize>() -> Result<[u8; N], Error> {
    let mut bytes = [0u8; N];
    getrandom::fill(&mut bytes)
        .map_err(|error| internal(format!("no randomness for a credential: {error}")))?;
    Ok(bytes)
}

/// The key `passphrase` makes with `salt`, at `cost`.
fn derived(passphrase: &str, salt: &[u8], cost: KdfCost) -> Result<Key, Error> {
    let params = Params::new(cost.memory_kib, cost.passes, cost.lanes, Some(KEY_LENGTH))
        .map_err(|error| internal(format!("the credentials' key cost is wrong: {error}")))?;
    let mut key = Zeroizing::new([0u8; KEY_LENGTH]);
    Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
        .hash_password_into(passphrase.as_bytes(), salt, key.as_mut_slice())
        .map_err(|error| internal(format!("deriving the credentials' key: {error}")))?;
    Ok(key)
}

fn cipher(key: &Key) -> XChaCha20Poly1305 {
    let key: &[u8; KEY_LENGTH] = key;
    XChaCha20Poly1305::new(key.into())
}

fn seal(
    key: &Key,
    nonce: &[u8; NONCE_LENGTH],
    plain: &[u8],
    bound_to: &[u8],
) -> Result<Vec<u8>, Error> {
    cipher(key)
        .encrypt(
            nonce.into(),
            Payload {
                msg: plain,
                aad: bound_to,
            },
        )
        .map_err(|_| internal("sealing a credential failed".to_owned()))
}

/// What was sealed, or none when the key is wrong or the row was changed.
fn opened(key: &Key, nonce: &[u8], sealed: &[u8], bound_to: &[u8]) -> Option<Zeroizing<Vec<u8>>> {
    let nonce: &[u8; NONCE_LENGTH] = nonce.try_into().ok()?;
    cipher(key)
        .decrypt(
            nonce.into(),
            Payload {
                msg: sealed,
                aad: bound_to,
            },
        )
        .ok()
        .map(Zeroizing::new)
}

/// What a credential's value is bound to: its name and kind.
fn binding(name: &str, kind: CredentialKind) -> Vec<u8> {
    let kind = match kind {
        CredentialKind::Token => "token",
        CredentialKind::SignIn => "signIn",
    };
    format!("weave credential\n{kind}\n{name}").into_bytes()
}

const PUSH_BINDING: &[u8] = b"weave APNs provider key v1";
const KEY_BINDING: &[u8] = b"weave credentials key";

fn locked() -> Error {
    errors::credentials_locked(
        "the Dispatcher's credentials are locked: `weave credentials unlock` opens them",
    )
}

impl Credentials {
    // This unaddressable slot can never be selected for a Host, git remote or machine.
    pub(crate) fn seal_provider(&self, plain: &[u8]) -> Result<SealedProvider, Error> {
        self.seal_private(plain, PUSH_BINDING)
    }

    pub(crate) fn seal_private(
        &self,
        plain: &[u8],
        binding: &[u8],
    ) -> Result<SealedProvider, Error> {
        let nonce = random::<NONCE_LENGTH>()?;
        let sealed = seal(&self.key()?, &nonce, plain, binding)?;
        Ok(SealedProvider {
            nonce: nonce.to_vec(),
            sealed,
        })
    }

    pub(crate) fn open_provider(&self, key: &SealedProvider) -> Result<Zeroizing<Vec<u8>>, Error> {
        self.open_private(key, PUSH_BINDING)
    }

    pub(crate) fn open_private(
        &self,
        key: &SealedProvider,
        binding: &[u8],
    ) -> Result<Zeroizing<Vec<u8>>, Error> {
        opened(&self.key()?, &key.nonce, &key.sealed, binding)
            .ok_or_else(|| internal("could not open private credentials".to_owned()))
    }

    /// Authenticate the inherited wrapping key against this database before any worker starts.
    pub(crate) fn open(store: &Store, mut restart: Option<RestartStore>) -> Self {
        let key = restart.as_mut().and_then(|cache| {
            if !cache.present() {
                return None;
            }
            let key = cache
                .read()
                .and_then(|wrapping| unseal_key(&wrapping, &store.sealed_key().ok()??));
            if key.is_none() {
                tracing::warn!("invalid restart key, starting with credentials locked");
                if let Err(error) = cache.clear() {
                    tracing::warn!(%error, "could not remove the stale restart descriptor");
                }
            }
            key
        });
        Self {
            access: Mutex::new(Access {
                key,
                restart,
                generation: 0,
            }),
        }
    }

    pub(crate) fn generation(&self) -> u64 {
        lock(&self.access).generation
    }

    pub(crate) fn is_unlocked(&self) -> bool {
        lock(&self.access).key.is_some()
    }

    pub(crate) fn status(&self, store: &Store) -> Result<CredentialsStatus, Error> {
        let (unlocked, remembered_until_reboot) = {
            let access = lock(&self.access);
            (
                access.key.is_some(),
                access.restart.as_ref().map(RestartStore::present),
            )
        };
        let state = if unlocked {
            CredentialsState::Unlocked
        } else if store.sealed_key().map_err(internal)?.is_some() {
            CredentialsState::Locked
        } else {
            CredentialsState::Unset
        };
        let count = store.credential_count().map_err(internal)?;
        Ok(CredentialsStatus {
            state,
            count,
            remembered_until_reboot,
        })
    }

    /// Take the passphrase and hold the data key it opens. With `create`, make the data key and
    /// seal it under `passphrase`, which only a store with none takes.
    pub(crate) fn unlock(
        &self,
        store: &Store,
        passphrase: &str,
        create: bool,
        cost: KdfCost,
        remember: bool,
        generation: u64,
    ) -> Result<CredentialsStatus, Error> {
        if remember && lock(&self.access).restart.is_none() {
            return Err(invalid("this Dispatcher cannot keep keys across restarts"));
        }
        let sealed = store.sealed_key().map_err(internal)?;
        let (key, wrapping) = match (sealed, create) {
            (Some(_), true) => {
                return Err(invalid(
                    "the credentials have a passphrase already: unlock with it",
                ));
            }
            (None, false) => {
                return Err(errors::credentials_locked(
                    "the credentials have no passphrase yet: `weave credentials unlock` sets one",
                ));
            }
            (None, true) => {
                if passphrase.chars().count() < SHORTEST_PASSPHRASE {
                    return Err(invalid(format!(
                        "a passphrase has at least {SHORTEST_PASSPHRASE} characters"
                    )));
                }
                let salt = random::<SALT_LENGTH>()?;
                let nonce = random::<NONCE_LENGTH>()?;
                let key: Key = Zeroizing::new(random::<KEY_LENGTH>()?);
                let wrapping = derived(passphrase, &salt, cost)?;
                let sealed = seal(&wrapping, &nonce, key.as_slice(), KEY_BINDING)?;
                // Another unlock may have set one meanwhile; only the first is kept.
                if !store
                    .set_sealed_key(&SealedKey {
                        salt: salt.to_vec(),
                        cost,
                        nonce: nonce.to_vec(),
                        sealed,
                    })
                    .map_err(internal)?
                {
                    return Err(invalid(
                        "the credentials have a passphrase already: unlock with it",
                    ));
                }
                (key, wrapping)
            }
            (Some(sealed), false) => {
                let wrapping = derived(passphrase, &sealed.salt, sealed.cost)?;
                let key = unseal_key(&wrapping, &sealed)
                    .ok_or_else(|| errors::unauthenticated("that isn't the passphrase"))?;
                (key, wrapping)
            }
        };
        {
            let mut access = lock(&self.access);
            if access.generation != generation {
                return Err(locked());
            }
            if remember && let Some(cache) = &mut access.restart {
                cache
                    .save(&wrapping)
                    .map_err(|e| internal(format!("keeping the key for restarts: {e}")))?;
            }
            access.key = Some(key);
        }
        self.status(store)
    }

    /// Forget the data key.
    pub(crate) fn lock(&self, store: &Store) -> Result<CredentialsStatus, Error> {
        {
            let mut access = lock(&self.access);
            access.generation = access.generation.wrapping_add(1);
            access.key = None;
            if let Some(cache) = &mut access.restart {
                cache
                    .clear()
                    .map_err(|e| internal(format!("clearing the restart key: {e}")))?;
            }
        }
        self.status(store)
    }

    fn key(&self) -> Result<Key, Error> {
        lock(&self.access).key.clone().ok_or_else(locked)
    }

    /// Keep `value` under `name`, in place of what was there.
    pub(crate) fn set(
        &self,
        store: &Store,
        name: &str,
        kind: CredentialKind,
        agent: Option<&str>,
        value: &str,
    ) -> Result<Credential, Error> {
        let name = name.trim();
        if name.is_empty() || name.len() > LONGEST_NAME || name.chars().any(char::is_control) {
            return Err(invalid(format!(
                "a credential's name is 1 to {LONGEST_NAME} characters on one line"
            )));
        }
        if value.is_empty() || value.len() > LONGEST_VALUE {
            return Err(invalid(format!(
                "a credential's value is 1 to {LONGEST_VALUE} bytes"
            )));
        }
        // A sign-in is for an agent, and is that agent's own file: checked by making the copy
        // a Host would get of it.
        let (agent, expires_at) = match (kind, agent) {
            (CredentialKind::SignIn, Some(agent)) => {
                let held = signins::copy(name, agent, value).map_err(invalid)?;
                (Some(agent), held.expires_at)
            }
            (CredentialKind::SignIn, None) => {
                return Err(invalid("a sign-in names the agent it is for"));
            }
            (CredentialKind::Token, Some(_)) => {
                return Err(invalid("only a sign-in is for an agent"));
            }
            (CredentialKind::Token, None) => (None, None),
        };
        let key = self.key()?;
        let nonce = random::<NONCE_LENGTH>()?;
        let sealed = seal(&key, &nonce, value.as_bytes(), &binding(name, kind))?;
        store
            .set_credential(name, kind, agent, expires_at, &nonce, &sealed)
            .map_err(internal)
    }

    /// Open a sign-in for renewal. Fails with `credentialsLocked` while locked, or invalid
    /// params when `name` doesn't exist or isn't a sign-in.
    pub(crate) fn open_for_renewal(
        &self,
        store: &Store,
        name: &str,
    ) -> Result<OpenedSignIn, Error> {
        let key = self.key()?;
        let kept = store
            .sealed_credential(name)
            .map_err(internal)?
            .ok_or_else(|| invalid(format!("no credential called {name}")))?;
        if kept.kind != CredentialKind::SignIn {
            return Err(invalid(format!(
                "{name} isn't a sign-in, so it isn't renewed"
            )));
        }
        let agent = kept
            .agent
            .ok_or_else(|| invalid(format!("sign-in {name} names no agent")))?;
        let plain = opened(
            &key,
            &kept.nonce,
            &kept.sealed,
            &binding(&kept.name, kept.kind),
        )
        .ok_or_else(|| internal(format!("credential {name} doesn't open with this key")))?;
        let value = std::str::from_utf8(&plain)
            .map_err(|_| internal(format!("credential {name} isn't text")))?
            .to_owned();
        Ok(OpenedSignIn {
            key,
            agent,
            value: Zeroizing::new(value),
            updated_at: kept.updated_at,
        })
    }

    /// Seal a renewed sign-in back under `name` if it hasn't been replaced or removed since
    /// `expected_updated_at`.
    pub(crate) fn save_renewed(
        store: &Store,
        key: &Key,
        name: &str,
        agent: &str,
        expected_updated_at: Timestamp,
        value: &str,
    ) -> Result<Option<Credential>, Error> {
        let held = signins::copy(name, agent, value).map_err(internal)?;
        let nonce = random::<NONCE_LENGTH>()?;
        let sealed = seal(
            key,
            &nonce,
            value.as_bytes(),
            &binding(name, CredentialKind::SignIn),
        )?;
        store
            .replace_renewed_credential(name, expected_updated_at, held.expires_at, &nonce, &sealed)
            .map_err(internal)
    }

    /// Backfill `expires_at` on any sign-in stored before migration 15 while unlocked.
    pub(crate) fn backfill_expiries(&self, store: &Store) {
        let Some(key) = lock(&self.access).key.clone() else {
            return;
        };
        let Ok(credentials) = store.credentials() else {
            return;
        };
        for credential in credentials {
            if credential.expires_at.is_some() {
                continue;
            }
            let (CredentialKind::SignIn, Some(agent)) = (credential.kind, &credential.agent) else {
                continue;
            };
            let Ok(Some(kept)) = store.sealed_credential(&credential.name) else {
                continue;
            };
            let Some(plain) = opened(
                &key,
                &kept.nonce,
                &kept.sealed,
                &binding(&kept.name, kept.kind),
            )
            .and_then(|plain| String::from_utf8(plain.to_vec()).ok().map(Zeroizing::new)) else {
                continue;
            };
            if let Ok(copy) = signins::copy(&credential.name, agent, &plain)
                && let Some(expires_at) = copy.expires_at
            {
                let _ = store.set_credential_expiry(&credential.name, expires_at);
            }
        }
    }

    /// The copies `host_id` holds at `now`: every sign-in (unable to renew), plus the git token
    /// of each git Project located on `host_id` that names one, scoped to that Project's remote
    /// with a 7-day cache lifetime. None while locked.
    pub(crate) fn for_host(
        &self,
        store: &Store,
        host_id: &str,
        now: Timestamp,
    ) -> Result<Option<Vec<HeldCredential>>, Error> {
        let Some(key) = lock(&self.access).key.clone() else {
            return Ok(None);
        };
        let mut copies = Vec::new();
        for credential in store.credentials().map_err(internal)? {
            let (CredentialKind::SignIn, Some(agent)) = (credential.kind, &credential.agent) else {
                continue;
            };
            let Some(kept) = store
                .sealed_credential(&credential.name)
                .map_err(internal)?
            else {
                continue;
            };
            let opened = opened(
                &key,
                &kept.nonce,
                &kept.sealed,
                &binding(&kept.name, kept.kind),
            )
            .and_then(|plain| String::from_utf8(plain.to_vec()).ok().map(Zeroizing::new));
            // One that won't open or isn't the agent's file any more is left out, not a
            // reason to give Hosts none.
            match opened.map(|value| signins::copy(&credential.name, agent, &value)) {
                Some(Ok(copy)) => {
                    if credential.expires_at.is_none()
                        && let Some(expires_at) = copy.expires_at
                    {
                        let _ = store.set_credential_expiry(&credential.name, expires_at);
                    }
                    copies.push(copy);
                }
                Some(Err(why)) => {
                    tracing::warn!(credential = %credential.name, %why, "a sign-in can't be given to Hosts");
                }
                None => {
                    tracing::warn!(credential = %credential.name, "a sign-in doesn't open with this key");
                }
            }
        }
        // Git credentials: only for git Projects that have a location on `host_id` and a remote.
        for project in store.projects().map_err(internal)? {
            if project.kind != ProjectKind::Git || project.location(host_id).is_none() {
                continue;
            }
            let (Some(remote), Some(cred_name)) = (&project.remote, &project.git_credential) else {
                continue;
            };
            let Some(kept) = store.sealed_credential(cred_name).map_err(internal)? else {
                continue;
            };
            if kept.kind != CredentialKind::Token {
                tracing::warn!(
                    project = %project.name,
                    credential = %cred_name,
                    "a Project's git credential is no longer a token; skipping"
                );
                continue;
            }
            let Some(plain) = opened(
                &key,
                &kept.nonce,
                &kept.sealed,
                &binding(&kept.name, kept.kind),
            )
            .and_then(|plain| String::from_utf8(plain.to_vec()).ok().map(Zeroizing::new)) else {
                tracing::warn!(
                    project = %project.name,
                    credential = %cred_name,
                    "a Project's git credential doesn't open with this key"
                );
                continue;
            };
            let token = plain.trim_end_matches(['\r', '\n']);
            if token.is_empty() || token.chars().any(char::is_control) {
                tracing::warn!(
                    project = %project.name,
                    credential = %cred_name,
                    "a Project's git credential isn't a single-line token; skipping"
                );
                continue;
            }
            copies.push(HeldCredential {
                name: format!("git:{}:{cred_name}", project.id),
                used: CredentialUse::Git {
                    remote: remote.clone(),
                    username: GIT_USERNAME.to_owned(),
                },
                value: token.to_owned(),
                expires_at: Some(now.saturating_add(GIT_CACHE_LIFETIME_MS)),
            });
        }
        Ok(Some(copies))
    }

    pub(crate) fn list(store: &Store) -> Result<Vec<Credential>, Error> {
        store.credentials().map_err(internal)
    }

    pub(crate) fn remove(store: &Store, name: &str) -> Result<(), Error> {
        if store.remove_credential(name).map_err(internal)? {
            Ok(())
        } else {
            Err(invalid(format!("no credential called {name}")))
        }
    }

    /// A credential's kind and value, for giving to a Host; none when there is none of that
    /// name. Never answered to a client.
    pub(crate) fn value(
        &self,
        store: &Store,
        name: &str,
    ) -> Result<Option<(CredentialKind, Zeroizing<String>)>, Error> {
        let key = self.key()?;
        let Some(kept) = store.sealed_credential(name).map_err(internal)? else {
            return Ok(None);
        };
        let plain = opened(
            &key,
            &kept.nonce,
            &kept.sealed,
            &binding(&kept.name, kept.kind),
        )
        .ok_or_else(|| internal(format!("credential {name} doesn't open with this key")))?;
        let value = std::str::from_utf8(&plain)
            .map_err(|_| internal(format!("credential {name} isn't text")))?
            .to_owned();
        Ok(Some((kept.kind, Zeroizing::new(value))))
    }
}
