//! The person's Projects (ADR 0031, WVE-189), which the Dispatcher keeps as the one of their
//! programs that sees every Host: each named, with at most one location on each Host, a
//! repository by its primary worktree or a directory outside one. Clients find out where a
//! directory lies in git from its Host and say so here; Hosts know nothing of Projects. Its own
//! computer and paired devices may change them. Hosts' agents read them, with the Host tool
//! `list_projects` ([`crate::calls`]), and name one to the thread tools; they change none. A
//! git Project's remote follows what a Host that resolves remotes reports for a location's
//! repository through its open threads (WVE-213, [`crate::link`]).

use std::collections::BTreeMap;
use std::collections::HashMap;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::Mutex;

use agent_client_protocol::ConnectionTo;
use agent_client_protocol::Error;
use weave_host_protocol::DispatcherClient;
use weave_host_protocol::dispatcher::AddProjectRequest;
use weave_host_protocol::dispatcher::CloneProjectRequest;
use weave_host_protocol::dispatcher::CloneProjectResponse;
use weave_host_protocol::dispatcher::CloneProtocol;
use weave_host_protocol::dispatcher::CredentialKind;
use weave_host_protocol::dispatcher::NewLocation;
use weave_host_protocol::dispatcher::Project;
use weave_host_protocol::dispatcher::ProjectCloneProgressNotification;
use weave_host_protocol::dispatcher::ProjectKind;
use weave_host_protocol::dispatcher::ProjectLocation;
use weave_host_protocol::dispatcher::UpdateProjectRequest;
use weave_host_protocol::errors;
use weave_host_protocol::worktrees::CancelCloneRepositoryRequest;
use weave_host_protocol::worktrees::CloneCredential;
use weave_host_protocol::worktrees::CloneRepositoryProgressNotification;
use weave_host_protocol::worktrees::CloneRepositoryRequest;
use weave_host_protocol::worktrees::REPOS_CLONE_FEATURE;

use crate::Shared;
use crate::internal;
use crate::invalid;
use crate::link;
use crate::lock;
use crate::store::Change;
use crate::store::ProjectError;
use crate::store::StoredHost;

/// Username paired with a PAT for HTTPS clones (works on GitHub, GitLab, Gitea/Forgejo).
const GIT_USERNAME: &str = "x-access-token";

/// In-flight `projects/clone` operations on the Dispatcher, keyed by `clone_id` so Host
/// progress notifications and `projects/cloneCancel` route back to the right Host and client.
#[derive(Default)]
pub(crate) struct ProjectClones {
    active: Mutex<HashMap<String, ActiveProjectClone>>,
}

struct ActiveProjectClone {
    host_id: String,
    project_id: String,
    notify_client: bool,
    client: ConnectionTo<DispatcherClient>,
}

impl ProjectClones {
    fn register(&self, clone_id: String, entry: ActiveProjectClone) -> Result<(), Error> {
        let mut active = lock(&self.active);
        if active.contains_key(&clone_id) {
            return Err(invalid(format!(
                "a clone with id {clone_id} is running already"
            )));
        }
        active.insert(clone_id, entry);
        Ok(())
    }

    fn finish(&self, clone_id: &str) {
        lock(&self.active).remove(clone_id);
    }

    fn target_host(&self, clone_id: &str) -> Option<String> {
        lock(&self.active)
            .get(clone_id)
            .map(|entry| entry.host_id.clone())
    }

    fn forward(&self, host_id: &str, progress: CloneRepositoryProgressNotification) {
        let target = {
            let active = lock(&self.active);
            active.get(&progress.clone_id).and_then(|entry| {
                (entry.host_id == host_id && entry.notify_client)
                    .then(|| (entry.project_id.clone(), entry.client.clone()))
            })
        };
        if let Some((project_id, client)) = target {
            let _ = client.send_notification(ProjectCloneProgressNotification {
                clone_id: progress.clone_id,
                project_id,
                host_id: host_id.to_owned(),
                phase: progress.phase,
                percent: progress.percent,
                message: progress.message,
            });
        }
    }
}

struct ProjectCloneGuard<'a> {
    clones: &'a ProjectClones,
    clone_id: String,
}

impl Drop for ProjectCloneGuard<'_> {
    fn drop(&mut self) {
        self.clones.finish(&self.clone_id);
    }
}

impl Shared {
    pub(crate) fn projects(&self) -> Result<Vec<Project>, Error> {
        self.store.projects().map_err(internal)
    }

    /// The Project `by` names, by id or name, ignoring case.
    pub(crate) fn project(&self, by: &str) -> Result<Project, Error> {
        self.store
            .project(by)
            .map_err(internal)?
            .ok_or_else(|| invalid(format!("there's no Project {by}")))
    }

    pub(crate) fn add_project(
        self: &Arc<Self>,
        request: AddProjectRequest,
    ) -> Result<Project, Error> {
        let project = self
            .store
            .add_project(
                &request.name,
                &request.location,
                request.git_credential.as_deref(),
            )
            .map_err(refused)?;
        tracing::info!(project = %project.name, kind = project.kind.name(), "added a Project");
        if project.git_credential.is_some() {
            self.sync_credentials();
            self.credentials_changed.notify_one();
        }
        Ok(project)
    }

    pub(crate) fn update_project(
        self: &Arc<Self>,
        request: UpdateProjectRequest,
    ) -> Result<Project, Error> {
        let change = Change {
            name: request.name,
            remove_host: request.remove_host,
            add: request.add,
            git_credential: request.git_credential,
        };
        let project = self
            .store
            .update_project(&request.project, change)
            .map_err(refused)?;
        tracing::info!(project = %project.name, "changed a Project");
        self.sync_credentials();
        self.credentials_changed.notify_one();
        Ok(project)
    }

    /// Note the remote `host`, a Host that resolves remotes (WVE-213), reports for the
    /// repository at `repo` there, which a git Project located there follows
    /// ([`crate::store::Store::reported_remote`]).
    pub(crate) fn reported_remote(self: &Arc<Self>, host: &StoredHost, repo: &Path, remote: &str) {
        match self.store.reported_remote(&host.host_id, repo, remote) {
            Ok(Some(project)) => {
                tracing::info!(
                    project = %project.name,
                    host = %host.host_id,
                    remote,
                    "a Project's remote is now what a Host it's on reports"
                );
                if project.git_credential.is_some() {
                    self.sync_credentials();
                }
            }
            Ok(None) => {}
            Err(why) => {
                tracing::warn!(host = %host.host_id, %why, "noting a repository's remote failed")
            }
        }
    }

    pub(crate) fn remove_project(self: &Arc<Self>, by: &str) -> Result<(), Error> {
        let project = self.store.remove_project(by).map_err(refused)?;
        tracing::info!(project = %project.name, "removed a Project");
        if project.git_credential.is_some() {
            self.sync_credentials();
            self.credentials_changed.notify_one();
        }
        Ok(())
    }

    /// Forward a `repos/cloneProgress` notification from `host_id` to the calling client.
    pub(crate) fn clone_progress(
        &self,
        host_id: &str,
        progress: CloneRepositoryProgressNotification,
    ) {
        self.project_clones.forward(host_id, progress);
    }

    /// `projects/cloneCancel`: cancel an in-flight clone on its target Host.
    pub(crate) async fn cancel_project_clone(&self, clone_id: &str) -> Result<(), Error> {
        let Some(host_id) = self.project_clones.target_host(clone_id) else {
            return Ok(());
        };
        if let Some(handle) = self.handle(&host_id) {
            let _ = handle
                .send(CancelCloneRepositoryRequest {
                    clone_id: clone_id.to_owned(),
                })
                .await;
        }
        Ok(())
    }

    /// `projects/clone`: clone a git Project onto a connected Host that doesn't have it yet,
    /// passing a one-shot HTTPS credential when configured, registering the new location, and
    /// syncing credentials to that Host (WVE-217).
    pub(crate) async fn clone_project(
        self: &Arc<Self>,
        request: CloneProjectRequest,
        client: ConnectionTo<DispatcherClient>,
    ) -> Result<CloneProjectResponse, Error> {
        let project = self.project(&request.project)?;
        if project.kind != ProjectKind::Git {
            return Err(invalid(format!(
                "{} is a directory Project and can't be cloned",
                project.name
            )));
        }
        let Some(remote) = project.remote.clone() else {
            return Err(invalid(format!(
                "{} has no git remote and can't be cloned",
                project.name
            )));
        };

        let host = self.find_host(&request.host)?;
        if let Some(existing) = project.location(&host.host_id) {
            return Err(invalid(format!(
                "{} already has a location on {} at {}",
                project.name,
                host.name,
                existing.path.display()
            )));
        }

        let Some(handle) = self.handle(&host.host_id) else {
            return Err(errors::host_unavailable(format!(
                "{} isn't connected to the Dispatcher now",
                host.name
            )));
        };
        if !handle
            .hello()
            .features
            .iter()
            .any(|feature| feature == REPOS_CLONE_FEATURE)
        {
            return Err(invalid(format!(
                "{}'s weave is too old to clone Projects: update weave there and try again",
                host.name
            )));
        }

        let url = match request
            .url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(explicit) => explicit.to_owned(),
            None => {
                let protocol = request.protocol.unwrap_or_else(|| {
                    if project.git_credential.is_some() {
                        CloneProtocol::Https
                    } else {
                        CloneProtocol::Ssh
                    }
                });
                derive_clone_url(&remote, protocol).map_err(invalid)?
            }
        };

        let path = match request.path {
            Some(path) => path,
            None => {
                let all_projects = self.projects()?;
                default_clone_path(
                    &project.name,
                    &remote,
                    &host.host_id,
                    handle.hello().host.projects_root.as_deref(),
                    &all_projects,
                )
            }
        };

        let credential = match (&project.git_credential, url.starts_with("https://")) {
            (Some(cred_name), true) => {
                if !self.credentials.is_unlocked() {
                    return Err(errors::credentials_locked(format!(
                        "the Dispatcher's credentials are locked, so {} can't use git credential \
                         {cred_name} to clone: run `weave credentials unlock` or clone over SSH",
                        project.name
                    )));
                }
                match self.credentials.value(&self.store, cred_name)? {
                    Some((CredentialKind::Token, plain)) => {
                        let token = plain.trim_end_matches(['\r', '\n']);
                        if token.is_empty() || token.chars().any(char::is_control) {
                            return Err(invalid(format!(
                                "git credential {cred_name} isn't a valid single-line token"
                            )));
                        }
                        Some(CloneCredential {
                            username: GIT_USERNAME.to_owned(),
                            password: token.to_owned(),
                        })
                    }
                    Some((CredentialKind::SignIn, _)) => {
                        return Err(invalid(format!(
                            "credential {cred_name} isn't a token and can't be used for git"
                        )));
                    }
                    None => {
                        return Err(invalid(format!(
                            "git credential {cred_name} attached to {} no longer exists",
                            project.name
                        )));
                    }
                }
            }
            _ => None,
        };

        let (clone_id, notify_client) = match request
            .clone_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
        {
            Some(given) => (given.to_owned(), true),
            None => (random_clone_id(), false),
        };

        self.project_clones.register(
            clone_id.clone(),
            ActiveProjectClone {
                host_id: host.host_id.clone(),
                project_id: project.id.clone(),
                notify_client,
                client: client.clone(),
            },
        )?;
        let _guard = ProjectCloneGuard {
            clones: &self.project_clones,
            clone_id: clone_id.clone(),
        };

        // If the client disconnects mid-clone, cancel the clone on the Host too.
        let cancel_handle = handle.clone();
        let cancel_id = clone_id.clone();
        let disconnect_watcher = tokio::spawn(async move {
            client.incoming_closed().await;
            let _ = cancel_handle
                .send(CancelCloneRepositoryRequest {
                    clone_id: cancel_id,
                })
                .await;
        });

        let cloned = handle
            .send(CloneRepositoryRequest {
                clone_id: Some(clone_id),
                url,
                path: path.clone(),
                credential,
            })
            .await;
        disconnect_watcher.abort();

        let cloned = match cloned {
            Ok(cloned) => cloned,
            Err(error) if link::again(&error) => {
                return Err(errors::host_unavailable(format!(
                    "{} disconnected while cloning {}: {}",
                    host.name,
                    project.name,
                    error_text(&error)
                )));
            }
            Err(error) => {
                return Err(errors::git_failed(format!(
                    "{} couldn't clone {} into {}: {}",
                    host.name,
                    project.name,
                    path.display(),
                    error_text(&error)
                )));
            }
        };

        let new_location = NewLocation {
            host_id: host.host_id.clone(),
            path: cloned.path.clone(),
            kind: ProjectKind::Git,
            remote: cloned.remote.or(Some(remote)),
        };
        let updated = self
            .store
            .update_project(
                &project.id,
                Change {
                    name: None,
                    remove_host: None,
                    add: Some(new_location),
                    git_credential: None,
                },
            )
            .map_err(refused)?;
        tracing::info!(
            project = %updated.name,
            host = %host.host_id,
            path = %cloned.path.display(),
            "cloned a Project onto a Host"
        );
        self.sync_credentials();
        self.credentials_changed.notify_one();
        Ok(CloneProjectResponse {
            project: updated,
            location: ProjectLocation {
                host_id: host.host_id,
                path: cloned.path,
            },
        })
    }

    /// Find a joined Host by id or name (ignoring case).
    fn find_host(&self, by: &str) -> Result<StoredHost, Error> {
        let hosts = self.store.hosts().map_err(internal)?;
        hosts
            .iter()
            .find(|host| host.host_id == by)
            .or_else(|| hosts.iter().find(|host| host.name.eq_ignore_ascii_case(by)))
            .cloned()
            .ok_or_else(|| invalid(format!("there's no Host {by}")))
    }
}

/// Build an HTTPS or SSH clone URL from a normalized Project remote identity such as
/// `github.com/owner/repo`.
pub(crate) fn derive_clone_url(remote: &str, protocol: CloneProtocol) -> Result<String, String> {
    let trimmed = remote.trim().trim_end_matches(".git");
    let Some((host, path)) = trimmed.split_once('/') else {
        return Err(format!("remote {remote:?} has no host/path to clone from"));
    };
    if host.is_empty() || path.is_empty() {
        return Err(format!("remote {remote:?} has no host/path to clone from"));
    }
    Ok(match protocol {
        CloneProtocol::Https => format!("https://{host}/{path}.git"),
        CloneProtocol::Ssh => format!("git@{host}:{path}.git"),
    })
}

/// Pick the default destination directory on `host_id` for cloning `project_name` (`remote`):
/// 1. `projects_root/<leaf>` when the Host configured `[host] projects_root`.
/// 2. `<common parent of existing git Projects on host_id>/<leaf>`.
/// 3. `~/repos/<leaf>`.
pub(crate) fn default_clone_path(
    project_name: &str,
    remote: &str,
    host_id: &str,
    projects_root: Option<&Path>,
    all_projects: &[Project],
) -> PathBuf {
    let leaf = repo_leaf_name(project_name, remote);
    if let Some(root) = projects_root {
        return root.join(&leaf);
    }
    if let Some(parent) = common_git_parent(host_id, all_projects) {
        return parent.join(&leaf);
    }
    PathBuf::from("~/repos").join(leaf)
}

fn repo_leaf_name(project_name: &str, remote: &str) -> String {
    let from_remote = remote
        .trim()
        .trim_end_matches('/')
        .trim_end_matches(".git")
        .rsplit('/')
        .next()
        .filter(|s| !s.is_empty() && *s != "." && *s != "..");
    if let Some(name) = from_remote {
        return name.to_owned();
    }
    let sanitized: String = project_name
        .trim()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.' {
                c
            } else {
                '-'
            }
        })
        .collect();
    if sanitized.is_empty() || sanitized.chars().all(|c| c == '.') {
        "repo".to_owned()
    } else {
        sanitized
    }
}

fn common_git_parent(host_id: &str, projects: &[Project]) -> Option<PathBuf> {
    let mut counts: BTreeMap<PathBuf, usize> = BTreeMap::new();
    for project in projects {
        if project.kind != ProjectKind::Git {
            continue;
        }
        let Some(location) = project.location(host_id) else {
            continue;
        };
        if let Some(parent) = location.path.parent()
            && parent != Path::new("/")
            && !parent.as_os_str().is_empty()
        {
            *counts.entry(parent.to_path_buf()).or_insert(0) += 1;
        }
    }
    counts
        .into_iter()
        .max_by(|(path_a, count_a), (path_b, count_b)| {
            count_a.cmp(count_b).then_with(|| path_b.cmp(path_a))
        })
        .map(|(path, _)| path)
}

fn random_clone_id() -> String {
    let mut bytes = [0u8; 8];
    let _ = getrandom::fill(&mut bytes);
    let mut id = String::from("cl-");
    for byte in bytes {
        use std::fmt::Write as _;
        let _ = write!(id, "{byte:02x}");
    }
    id
}

fn error_text(error: &Error) -> String {
    if !error.message.is_empty() {
        error.message.clone()
    } else {
        error.to_string()
    }
}

fn refused(error: ProjectError) -> Error {
    match error {
        ProjectError::Refused(why) => invalid(why),
        ProjectError::Failed(why) => internal(why),
    }
}

#[cfg(test)]
mod tests {
    use pretty_assertions::assert_eq;

    use super::*;

    fn git_project(name: &str, host_id: &str, path: &str) -> Project {
        Project {
            id: format!("p-{name}"),
            name: name.to_owned(),
            kind: ProjectKind::Git,
            remote: Some(format!("github.com/o/{name}")),
            git_credential: None,
            locations: vec![ProjectLocation {
                host_id: host_id.to_owned(),
                path: PathBuf::from(path),
            }],
            created_at: 1,
            updated_at: 1,
        }
    }

    #[test]
    fn derives_https_and_ssh_clone_urls() {
        assert_eq!(
            derive_clone_url("github.com/jacobfvanzyl/weave", CloneProtocol::Https),
            Ok("https://github.com/jacobfvanzyl/weave.git".to_owned())
        );
        assert_eq!(
            derive_clone_url("github.com/jacobfvanzyl/weave", CloneProtocol::Ssh),
            Ok("git@github.com:jacobfvanzyl/weave.git".to_owned())
        );
        assert_eq!(
            derive_clone_url("gitlab.com/group/sub/repo", CloneProtocol::Ssh),
            Ok("git@gitlab.com:group/sub/repo.git".to_owned())
        );
        assert!(derive_clone_url("invalid-remote", CloneProtocol::Https).is_err());
    }

    #[test]
    fn picks_default_clone_path_in_priority_order() {
        let projects = vec![
            git_project("odin", "h-homelab", "/var/home/admin/Documents/odin"),
            git_project("weave", "h-homelab", "/var/home/admin/Documents/weave"),
        ];
        assert_eq!(
            default_clone_path(
                "Nova",
                "github.com/o/nova",
                "h-homelab",
                Some(Path::new("/srv/code")),
                &projects,
            ),
            PathBuf::from("/srv/code/nova")
        );
        assert_eq!(
            default_clone_path("Nova", "github.com/o/nova", "h-homelab", None, &projects),
            PathBuf::from("/var/home/admin/Documents/nova")
        );
        assert_eq!(
            default_clone_path("Nova", "github.com/o/nova", "h-cloud", None, &projects),
            PathBuf::from("~/repos/nova")
        );
    }
}
