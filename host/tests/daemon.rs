//! Machine services over the real Host connection.

#![allow(clippy::expect_used)]

use std::path::Path;
use std::path::PathBuf;
use std::time::Duration;

use agent_client_protocol::Error;
use pretty_assertions::assert_eq;
use tokio::sync::mpsc::UnboundedReceiver;
use weave_host::Daemon;
use weave_host::DaemonConfig;
use weave_host::environment::Environment;
use weave_host_client::HostConnection;
use weave_host_client::HostEvent;
use weave_host_protocol::errors;
use weave_host_protocol::hello::ClientCapabilities;
use weave_host_protocol::hello::ClientInfo;
use weave_host_protocol::worktrees::CreateWorktreeRequest;
use weave_host_protocol::worktrees::CreateWorktreeResponse;
use weave_host_protocol::worktrees::FEATURE as WORKTREES_FEATURE;
use weave_host_protocol::worktrees::ListWorktreeBasesRequest;
use weave_host_protocol::worktrees::ListWorktreesRequest;
use weave_host_protocol::worktrees::WORKTREE_BASES_FEATURE;
const WAIT: Duration = Duration::from_secs(10);
struct World {
    dir: tempfile::TempDir,
}

impl World {
    fn new() -> Self {
        let dir = tempfile::tempdir().expect("tempdir");
        Self { dir }
    }
    fn daemon(&self, persistent: bool) -> Daemon {
        Daemon::new(self.config(persistent))
    }
    fn config(&self, persistent: bool) -> DaemonConfig {
        DaemonConfig {
            sessions: persistent.then(|| self.dir.path().join("layouts")),
            environment: Environment {
                vars: ISOLATED_GIT
                    .iter()
                    .map(|(name, value)| ((*name).to_owned(), (*value).to_owned()))
                    .collect(),
                ..Environment::default()
            }
            .into(),
            git_credentials_socket: None,
            ..DaemonConfig::in_process(None)
        }
    }
    fn cwd(&self) -> PathBuf {
        self.dir.path().to_path_buf()
    }

    /// A repository at `code/weave` with one commit on `main`, by its path with symlinks
    /// resolved, as the Host gives paths in repositories.
    fn repository(&self) -> PathBuf {
        let repo = self.dir.path().join("code/weave");
        std::fs::create_dir_all(&repo).expect("the repository's directory");
        git(&repo, &["init", "-q", "-b", "main"]);
        std::fs::write(repo.join("README.md"), "weave\n").expect("a file");
        git(&repo, &["add", "README.md"]);
        git(&repo, &["commit", "-q", "-m", "init"]);
        repo.canonicalize().expect("canonical")
    }

    async fn client(&self, daemon: &Daemon) -> TestClient {
        self.client_with(daemon, ClientCapabilities::default())
            .await
    }

    async fn client_with(&self, daemon: &Daemon, capabilities: ClientCapabilities) -> TestClient {
        let (connection, events) = HostConnection::connect(
            daemon.connect_in_process(),
            ClientInfo {
                name: "test".to_owned(),
                version: "0".to_owned(),
            },
            capabilities,
        )
        .await
        .expect("connect");
        TestClient { connection, events }
    }
}

struct TestClient {
    connection: HostConnection,
    events: UnboundedReceiver<HostEvent>,
}
const ISOLATED_GIT: &[(&str, &str)] = &[
    ("GIT_CONFIG_GLOBAL", "/dev/null"),
    ("GIT_CONFIG_NOSYSTEM", "1"),
    ("GIT_AUTHOR_NAME", "Test"),
    ("GIT_AUTHOR_EMAIL", "test@example.com"),
    ("GIT_COMMITTER_NAME", "Test"),
    ("GIT_COMMITTER_EMAIL", "test@example.com"),
];

/// Run git in `dir`, as the person would in a terminal; what it printed.
fn git(dir: &Path, args: &[&str]) -> String {
    let output = std::process::Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .envs(ISOLATED_GIT.iter().copied())
        .output()
        .expect("git runs");
    assert!(
        output.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).trim().to_owned()
}
#[tokio::test]
async fn a_client_makes_a_worktree_beside_the_repository() {
    let world = World::new();
    let repo = world.repository();
    let daemon = world.daemon(false);
    let client = world.client(&daemon).await;
    assert!(
        client
            .connection
            .hello()
            .features
            .iter()
            .any(|feature| feature == WORKTREES_FEATURE)
    );
    let create = |branch: &str, base: Option<&str>| CreateWorktreeRequest {
        repo: repo.clone(),
        branch: branch.to_owned(),
        base: base.map(str::to_owned),
        fetch_from: None,
        require_local: false,
    };

    // Where worktrunk would put it, on a new branch from the default one.
    let created = client
        .connection
        .send(create("feature/auth", None))
        .await
        .expect("worktrees/create");
    let worktree = repo.with_file_name("weave.feature-auth");
    assert_eq!(
        created,
        CreateWorktreeResponse {
            path: worktree.clone(),
            branch: "feature/auth".to_owned(),
            created_branch: true,
        }
    );
    assert_eq!(
        git(&worktree, &["rev-parse", "--abbrev-ref", "HEAD"]),
        "feature/auth"
    );
    // A branch that exists is checked out rather than made, and takes no base.
    git(&repo, &["branch", "existing"]);
    let refused = client
        .connection
        .send(create("existing", Some("main")))
        .await;
    assert!(refused.is_err(), "{refused:?}");
    let existing = client
        .connection
        .send(create("existing", None))
        .await
        .expect("a worktree for a branch that exists");
    assert!(!existing.created_branch);
    assert_eq!(existing.path, repo.with_file_name("weave.existing"));

    // A branch another worktree has, a name that isn't a branch's, and a directory outside
    // any repository are refused.
    for (request, code) in [
        (create("feature/auth", None), None),
        (create("bad..name", None), None),
        (create("-f", None), None),
        (
            CreateWorktreeRequest {
                repo: world.cwd(),
                ..create("elsewhere", None)
            },
            Some(errors::NOT_A_REPOSITORY),
        ),
    ] {
        let refused = client.connection.send(request).await;
        assert!(
            refused
                .as_ref()
                .is_err_and(|error| code.is_none_or(|code| errors::is(error, code))),
            "{refused:?}"
        );
    }
}

#[tokio::test]
async fn worktree_bases_include_local_and_cached_branches_even_when_origin_is_offline() {
    let world = World::new();
    let repo = world.repository();
    let daemon = world.daemon(false);
    let client = world.client(&daemon).await;
    assert!(
        client
            .connection
            .hello()
            .features
            .iter()
            .any(|f| f == WORKTREE_BASES_FEATURE)
    );
    let list = |query: Option<&str>| ListWorktreeBasesRequest {
        repo: repo.clone(),
        query: query.map(str::to_owned),
        cursor: None,
    };
    let local = client
        .connection
        .send(list(None))
        .await
        .expect("local branches");
    let head = git(&repo, &["rev-parse", "HEAD"]);
    assert!(!local.has_origin);
    assert_eq!(local.branches.len(), 1);
    assert_eq!(local.branches[0].head, head);
    assert_eq!(local.branches[0].remote, None);

    git(&repo, &["remote", "add", "origin", "../offline"]);
    git(&repo, &["remote", "add", "team/fork", "../also-offline"]);
    git(&repo, &["branch", "aa"]);
    git(&repo, &["branch", "trunk"]);
    git(&repo, &["tag", "a-tag"]);
    for name in [
        "origin/trunk",
        "origin/feature/Auth",
        "team/fork/feature/Auth",
    ] {
        git(
            &repo,
            &["update-ref", &format!("refs/remotes/{name}"), "HEAD"],
        );
    }
    git(&repo, &["remote", "set-head", "origin", "trunk"]);
    let checkout = client
        .connection
        .send(ListWorktreesRequest { repo: repo.clone() })
        .await
        .expect("repository with a local path remote");
    assert_eq!(checkout.default_branch.as_deref(), Some("trunk"));
    assert_eq!(checkout.remote, None);
    let all = client
        .connection
        .send(list(None))
        .await
        .expect("cached branches");
    assert!(all.has_origin);
    assert_eq!(all.next_cursor, None);
    assert!(all.branches.iter().all(|base| base.head == head));
    let names: Vec<_> = all
        .branches
        .iter()
        .map(|base| (base.remote.as_deref(), base.name.as_str()))
        .collect();
    assert_eq!(
        names,
        [
            (None, "trunk"),
            (Some("origin"), "trunk"),
            (None, "aa"),
            (None, "main"),
            (Some("origin"), "feature/Auth"),
            (Some("team/fork"), "feature/Auth"),
        ]
    );
    let matched = client
        .connection
        .send(list(Some("ORIGIN/feature/a")))
        .await
        .expect("filtered branches");
    assert_eq!(matched.branches, all.branches[4..5]);
    let bad = client
        .connection
        .send(ListWorktreeBasesRequest {
            repo: world.cwd(),
            ..list(None)
        })
        .await
        .expect_err("outside a repository");
    assert!(errors::is(&bad, errors::NOT_A_REPOSITORY));
}

#[tokio::test]
async fn a_fresh_worktree_uses_only_the_requested_origin_commit_and_leaves_the_checkout_alone() {
    let world = World::new();
    let repo = world.repository();
    let origin = repo.with_file_name("upstream");
    git(
        &repo,
        &["clone", "--quiet", "--no-hardlinks", ".", "../upstream"],
    );
    git(&repo, &["remote", "add", "origin", "../upstream"]);
    git(&repo, &["fetch", "--quiet", "origin"]);
    git(&repo, &["remote", "set-head", "origin", "main"]);
    let cached = git(&repo, &["rev-parse", "refs/remotes/origin/main"]);
    let fetch_head = std::fs::read(repo.join(".git/FETCH_HEAD")).expect("FETCH_HEAD");
    git(&repo, &["commit", "--allow-empty", "-qm", "local ahead"]);
    let local = git(&repo, &["rev-parse", "HEAD"]);
    std::fs::write(repo.join("README.md"), "uncommitted").expect("local changes");
    git(&origin, &["commit", "--allow-empty", "-qm", "origin ahead"]);
    let main = git(&origin, &["rev-parse", "HEAD"]);
    // The default has changed on origin since the last fetch.
    git(&origin, &["switch", "-qc", "release/next"]);
    git(&origin, &["commit", "--allow-empty", "-qm", "new default"]);
    let default = git(&origin, &["rev-parse", "HEAD"]);
    // The local transport stands in for a private Project. It refuses a fetch that can
    // prompt or didn't get the Host's credential helper. No credential or server is needed.
    git(
        &repo,
        &[
            "config",
            "remote.origin.uploadpack",
            r#"test "$GIT_TERMINAL_PROMPT" = 0 && test -n "$WEAVE_GIT_CREDENTIAL_SOCKET" && git upload-pack"#,
        ],
    );
    let mut config = world.config(false);
    config.git_credentials_socket = Some(world.cwd().join("git-credentials.sock"));
    config.git_credential_helper = Some(world.cwd().join("weave"));
    let daemon = Daemon::new(config);
    let client = world.client(&daemon).await;
    for (branch, base, fresh, expected) in [
        ("feature/auth", Some("main"), true, &main),
        ("fresh-default", None, true, &default),
        ("fresh-nested", Some("release/next"), true, &default),
        ("cached", Some("refs/remotes/origin/main"), false, &cached),
        ("local", Some("refs/heads/main"), false, &local),
    ] {
        let made = client
            .connection
            .send(CreateWorktreeRequest {
                repo: repo.clone(),
                branch: branch.to_owned(),
                base: base.map(str::to_owned),
                fetch_from: fresh.then(|| "origin".to_owned()),
                require_local: false,
            })
            .await
            .expect("worktree created");
        assert!(made.created_branch);
        assert_eq!(
            made.path,
            repo.with_file_name(format!("weave.{}", branch.replace('/', "-")))
        );
        assert_eq!(&git(&made.path, &["rev-parse", "HEAD"]), expected);
        assert!(git(&made.path, &["status", "--porcelain"]).is_empty());
    }
    assert_eq!(git(&repo, &["rev-parse", "HEAD"]), local);
    assert_eq!(
        git(&repo, &["rev-parse", "refs/remotes/origin/main"]),
        cached
    );
    assert_eq!(
        std::fs::read(repo.join(".git/FETCH_HEAD")).expect("FETCH_HEAD"),
        fetch_head
    );
    assert_eq!(
        std::fs::read_to_string(repo.join("README.md")).expect("dirty file"),
        "uncommitted"
    );
    assert!(git(&repo, &["for-each-ref", "refs/weave"]).is_empty());
}

#[tokio::test]
async fn a_failed_origin_fetch_never_creates_a_worktree_or_falls_back_to_cached_refs() {
    let world = World::new();
    let repo = world.repository();
    let daemon = world.daemon(false);
    let client = world.client(&daemon).await;
    let create = |base: Option<&str>| CreateWorktreeRequest {
        repo: repo.clone(),
        branch: "new".to_owned(),
        base: base.map(str::to_owned),
        fetch_from: Some("origin".to_owned()),
        require_local: false,
    };
    // No origin, even if git could open a repository at that relative path.
    git(
        &repo,
        &["clone", "--quiet", "--no-hardlinks", ".", "origin"],
    );
    let missing = client
        .connection
        .send(create(None))
        .await
        .expect_err("no origin");
    assert!(errors::is(&missing, errors::GIT_FAILED));
    git(
        &repo,
        &[
            "config",
            "remote.origin.fetch",
            "+refs/heads/*:refs/remotes/origin/*",
        ],
    );
    client
        .connection
        .send(create(None))
        .await
        .expect_err("origin has no configured URL");
    git(&repo, &["config", "remote.origin.url", "./origin"]);
    git(&repo, &["update-ref", "refs/remotes/origin/gone", "HEAD"]);
    let gone = client
        .connection
        .send(create(Some("gone")))
        .await
        .expect_err("branch deleted upstream");
    assert!(errors::is(&gone, errors::GIT_FAILED));
    for base in [
        "refs/heads/main",
        "origin/main",
        "HEAD",
        "main~1",
        "-f",
        "main:other",
        "*",
        "@{-1}",
    ] {
        client
            .connection
            .send(create(Some(base)))
            .await
            .expect_err("not a bare branch name");
    }
    git(&repo, &["branch", "exists"]);
    client
        .connection
        .send(CreateWorktreeRequest {
            branch: "exists".to_owned(),
            ..create(None)
        })
        .await
        .expect_err("fresh start requires a new branch");
    assert!(!repo.with_file_name("weave.exists").exists());
    git(&repo, &["remote", "set-url", "origin", "../offline-secret"]);
    let failed = client
        .connection
        .send(create(Some("main")))
        .await
        .expect_err("unreachable origin");
    assert!(errors::is(&failed, errors::GIT_FAILED));
    assert!(!format!("{failed:?}").contains("offline-secret"));
    assert!(!repo.with_file_name("weave.new").exists());
    assert!(git(&repo, &["branch", "--list", "new"]).is_empty());
    assert!(git(&repo, &["for-each-ref", "refs/weave"]).is_empty());
}

#[tokio::test]
async fn a_listed_local_worktree_branch_must_still_exist_at_start() {
    let world = World::new();
    let repo = world.repository();
    let daemon = world.daemon(false);
    let client = world.client(&daemon).await;
    let create = CreateWorktreeRequest {
        repo: repo.clone(),
        branch: "topic".to_owned(),
        base: None,
        fetch_from: None,
        require_local: true,
    };
    git(&repo, &["branch", "topic"]);
    let listed = client
        .connection
        .send(ListWorktreeBasesRequest {
            repo: repo.clone(),
            query: Some("topic".to_owned()),
            cursor: None,
        })
        .await
        .expect("listed");
    assert_eq!(listed.branches[0].name, "topic");
    git(&repo, &["branch", "-m", "topic", "renamed"]);
    for has_remote in [false, true] {
        if has_remote {
            git(&repo, &["remote", "add", "origin", "../offline"]);
            git(&repo, &["update-ref", "refs/remotes/origin/topic", "HEAD"]);
        }
        let failed = client
            .connection
            .send(create.clone())
            .await
            .expect_err("branch removed");
        assert!(format!("{failed:?}").contains("no longer exists"));
        assert!(git(&repo, &["branch", "--list", "topic"]).is_empty());
        assert!(!repo.with_file_name("weave.topic").exists());
    }
    for bad in [
        CreateWorktreeRequest {
            base: Some("main".to_owned()),
            ..create.clone()
        },
        CreateWorktreeRequest {
            fetch_from: Some("origin".to_owned()),
            ..create.clone()
        },
    ] {
        client
            .connection
            .send(bad)
            .await
            .expect_err("ambiguous intent");
    }
    git(&repo, &["branch", "-m", "renamed", "topic"]);
    let made = client
        .connection
        .send(create)
        .await
        .expect("existing local branch");
    assert!(!made.created_branch);
    assert_eq!(git(&made.path, &["branch", "--show-current"]), "topic");
    assert_eq!(git(&repo, &["branch", "--show-current"]), "main");
}

#[tokio::test]
async fn a_fresh_worktree_can_follow_a_differently_named_upstream_on_a_configured_remote() {
    let world = World::new();
    let repo = world.repository();
    let upstream = repo.with_file_name("upstream");
    git(
        &repo,
        &["clone", "--quiet", "--no-hardlinks", ".", "../upstream"],
    );
    git(&upstream, &["checkout", "-q", "-b", "trunk"]);
    git(&repo, &["remote", "add", "origin", "../offline"]);
    git(&repo, &["remote", "add", "team/fork", "../upstream"]);
    git(&repo, &["fetch", "--quiet", "team/fork"]);
    git(&repo, &["branch", "--track", "dev", "team/fork/trunk"]);
    git(&repo, &["update-ref", "refs/remotes/origin/dev", "HEAD"]);
    git(
        &upstream,
        &[
            "-c",
            "user.email=weave@example.com",
            "-c",
            "user.name=Weave",
            "commit",
            "--allow-empty",
            "-qm",
            "fresh",
        ],
    );
    let daemon = world.daemon(false);
    let client = world.client(&daemon).await;
    let listed = client
        .connection
        .send(ListWorktreeBasesRequest {
            repo: repo.clone(),
            query: None,
            cursor: None,
        })
        .await
        .expect("listed");
    let target = listed
        .branches
        .iter()
        .find(|row| row.name == "dev" && row.remote.is_none())
        .and_then(|row| row.fetch.as_ref())
        .expect("tracked upstream");
    assert_eq!(target.name, "trunk");
    assert_eq!(target.remote, "team/fork");
    assert!(
        listed
            .branches
            .iter()
            .any(|row| row.remote.as_deref() == Some("team/fork")
                && row.name == "trunk"
                && row.fetch.as_ref() == Some(target))
    );
    let create = CreateWorktreeRequest {
        repo: repo.clone(),
        branch: "fresh".to_owned(),
        base: Some(target.name.clone()),
        fetch_from: Some(target.remote.clone()),
        require_local: false,
    };
    for bad in ["../upstream", "./", "-v", "file:///upstream", "unknown", ""] {
        client
            .connection
            .send(CreateWorktreeRequest {
                fetch_from: Some(bad.to_owned()),
                ..create.clone()
            })
            .await
            .expect_err("needs a configured remote");
    }
    assert!(!repo.with_file_name("weave.fresh").exists());
    let made = client.connection.send(create).await.expect("fresh start");
    assert_eq!(
        git(&made.path, &["rev-parse", "HEAD"]),
        git(&upstream, &["rev-parse", "HEAD"])
    );
    assert_eq!(
        git(&repo, &["rev-parse", "team/fork/trunk"]),
        git(&repo, &["rev-parse", "HEAD"])
    );
    assert!(git(&repo, &["for-each-ref", "refs/weave"]).is_empty());
}

#[tokio::test]
async fn a_successful_checkout_hook_that_detaches_a_worktree_prevents_launch() {
    use std::os::unix::fs::PermissionsExt;
    let world = World::new();
    let repo = world.repository();
    let hooks = repo.join(".git").join("fixture-hooks");
    std::fs::create_dir(&hooks).expect("hook directory");
    git(
        &repo,
        &[
            "config",
            "core.hooksPath",
            hooks.to_str().expect("hook path"),
        ],
    );
    let hook = hooks.join("post-checkout");
    std::fs::write(&hook, "#!/bin/sh\ngit -c core.hooksPath=/dev/null checkout --quiet --detach HEAD || exit 1\necho private-hook-output >&2\necho kept > progress\nexit 0\n").expect("hook");
    std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).expect("mode");
    let daemon = world.daemon(false);
    let client = world.client(&daemon).await;
    let failed = client
        .connection
        .send(CreateWorktreeRequest {
            repo: repo.clone(),
            branch: "hook".to_owned(),
            base: Some("main".to_owned()),
            fetch_from: None,
            require_local: false,
        })
        .await
        .expect_err("changed before launch");
    let detail = format!("{failed:?}");
    assert!(errors::is(&failed, errors::GIT_FAILED));
    assert!(!detail.contains("private-hook-output"));
    assert!(detail.contains("couldn’t be verified"), "{detail}");
    let retained = repo.with_file_name("weave.hook");
    assert_eq!(git(&retained, &["branch", "--show-current"]), "");
    assert!(retained.join("progress").is_file());
    assert_eq!(git(&repo, &["branch", "--show-current"]), "main");
}

#[tokio::test]
async fn worktree_names_cannot_shadow_a_parent_or_child_branch() {
    let world = World::new();
    let repo = world.repository();
    git(&repo, &["branch", "weave"]);
    git(&repo, &["branch", "tools/desktop"]);
    let daemon = world.daemon(false);
    let client = world.client(&daemon).await;
    for (name, conflict) in [("weave/new", "weave"), ("tools", "tools/desktop")] {
        let failed = client
            .connection
            .send(CreateWorktreeRequest {
                repo: repo.clone(),
                branch: name.to_owned(),
                base: None,
                // No origin. The local conflict should be clear before attempting to fetch.
                fetch_from: Some("origin".to_owned()),
                require_local: false,
            })
            .await
            .expect_err("conflicting branch name");
        let detail = format!("{failed:?}");
        assert!(
            detail.contains(conflict) && detail.contains("conflicts"),
            "{detail}"
        );
    }
    // A shared string prefix without a slash is fine.
    let made = client
        .connection
        .send(CreateWorktreeRequest {
            repo: repo.clone(),
            branch: "weave-backup".to_owned(),
            base: None,
            fetch_from: None,
            require_local: false,
        })
        .await
        .expect("nonconflicting branch");
    assert_eq!(made.path, repo.with_file_name("weave.weave-backup"));
}

#[tokio::test]
async fn a_worktree_left_by_a_failed_hook_is_recoverable_without_exposing_its_output() {
    use std::os::unix::fs::PermissionsExt;

    let world = World::new();
    let repo = world.repository();
    let hooks = repo.join(".git").join("fixture-hooks");
    std::fs::create_dir(&hooks).expect("hook directory");
    git(
        &repo,
        &[
            "config",
            "core.hooksPath",
            hooks.to_str().expect("hook path"),
        ],
    );
    let hook = hooks.join("post-checkout");
    std::fs::write(
        &hook,
        "#!/bin/sh\necho incomplete > progress\necho private-hook-output >&2\nexit 1\n",
    )
    .expect("hook");
    std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).expect("mode");
    let daemon = world.daemon(false);
    let client = world.client(&daemon).await;
    let failed = client
        .connection
        .send(CreateWorktreeRequest {
            repo: repo.clone(),
            branch: "hook".to_owned(),
            base: Some("main".to_owned()),
            fetch_from: None,
            require_local: false,
        })
        .await
        .expect_err("hook failed");
    let detail = format!("{failed:?}");
    assert!(errors::is(&failed, errors::GIT_FAILED));
    assert!(!detail.contains("private-hook-output"));
    assert!(
        detail.contains("setup failed") && detail.contains("weave.hook"),
        "{detail}"
    );
    let retained = repo.with_file_name("weave.hook");
    assert_eq!(git(&retained, &["branch", "--show-current"]), "hook");
    assert!(retained.join("progress").is_file());
    assert!(!repo.join("progress").exists());
    assert_eq!(git(&repo, &["branch", "--show-current"]), "main");
}

mod repos {
    use pretty_assertions::assert_eq;
    use weave_host_protocol::worktrees::FilesMade;
    use weave_host_protocol::worktrees::InitRepositoryRequest;
    use weave_host_protocol::worktrees::InitRepositoryResponse;
    use weave_host_protocol::worktrees::REPOS_INIT_FEATURE;
    use weave_host_protocol::worktrees::RepositoryFile;

    use super::*;

    /// A Bot's first memory files, as the Dispatcher asks for them.
    fn init(path: &Path) -> InitRepositoryRequest {
        InitRepositoryRequest {
            path: path.to_path_buf(),
            files: vec![
                RepositoryFile {
                    path: "AGENTS.md".into(),
                    text: "# odin\n".to_owned(),
                },
                RepositoryFile {
                    path: "CLAUDE.md".into(),
                    text: "@AGENTS.md\n".to_owned(),
                },
            ],
            message: "Start odin's home".to_owned(),
        }
    }

    /// The files the latest commit in `dir` changed, and its message.
    fn committed(dir: &Path) -> (String, String) {
        (
            git(dir, &["show", "--name-only", "--format=", "HEAD"]),
            git(dir, &["log", "-1", "--format=%s"]),
        )
    }

    #[tokio::test]
    async fn a_new_directory_becomes_a_repository_with_its_files_committed() {
        let world = World::new();
        let daemon = world.daemon(false);
        let client = world.client(&daemon).await;
        assert!(
            client
                .connection
                .hello()
                .features
                .iter()
                .any(|feature| feature == REPOS_INIT_FEATURE)
        );
        let home = world.cwd().join("bots/odin");
        let made = client
            .connection
            .send(init(&home))
            .await
            .expect("repos/init");
        let path = home.canonicalize().expect("made");
        assert_eq!(
            made,
            InitRepositoryResponse {
                path: path.clone(),
                created: true,
                initialized: true,
                files: Some(FilesMade::Committed),
            }
        );
        assert_eq!(
            committed(&path),
            (
                "AGENTS.md\nCLAUDE.md".to_owned(),
                "Start odin's home".to_owned()
            )
        );
        assert_eq!(
            std::fs::read_to_string(path.join("CLAUDE.md")).expect("written"),
            "@AGENTS.md\n"
        );
        assert_eq!(git(&path, &["status", "--porcelain"]), "");
        assert_eq!(
            git(&path, &["rev-parse", "--show-toplevel"]),
            path.display().to_string()
        );
    }

    #[tokio::test]
    async fn an_empty_directory_becomes_a_repository() {
        let world = World::new();
        let daemon = world.daemon(false);
        let client = world.client(&daemon).await;
        let home = world.cwd().join("odin");
        std::fs::create_dir_all(&home).expect("a directory");
        let made = client
            .connection
            .send(init(&home))
            .await
            .expect("repos/init");
        assert_eq!(
            (made.created, made.initialized, made.files),
            (false, true, Some(FilesMade::Committed))
        );
        // Without files, it's only made a repository, and there's nothing to say of them.
        let bare = world.cwd().join("bare");
        let made = client
            .connection
            .send(InitRepositoryRequest {
                path: bare.clone(),
                files: Vec::new(),
                message: String::new(),
            })
            .await
            .expect("repos/init");
        assert_eq!(
            (made.created, made.initialized, made.files),
            (true, true, None)
        );
        assert!(bare.join(".git").is_dir());
    }

    /// The top of a repository is kept, and only the files are committed: what was staged or
    /// untracked there stays so.
    #[tokio::test]
    async fn a_repository_is_kept_and_only_the_files_are_committed() {
        let world = World::new();
        let repo = world.repository();
        let daemon = world.daemon(false);
        let client = world.client(&daemon).await;
        std::fs::write(repo.join("README.md"), "changed\n").expect("a change");
        git(&repo, &["add", "README.md"]);
        std::fs::write(repo.join("scratch.txt"), "mine\n").expect("an untracked file");
        let made = client
            .connection
            .send(init(&repo))
            .await
            .expect("repos/init");
        assert_eq!(
            made,
            InitRepositoryResponse {
                path: repo.clone(),
                created: false,
                initialized: false,
                files: Some(FilesMade::Committed),
            }
        );
        assert_eq!(committed(&repo).0, "AGENTS.md\nCLAUDE.md");
        assert_eq!(
            git(&repo, &["status", "--porcelain"]),
            "M  README.md\n?? scratch.txt"
        );
    }

    /// A directory inside another repository's work tree is refused, and one that isn't there
    /// isn't made.
    #[tokio::test]
    async fn a_directory_inside_another_repository_is_refused() {
        let world = World::new();
        let repo = world.repository();
        let daemon = world.daemon(false);
        let client = world.client(&daemon).await;
        let inside = repo.join("bots/odin");
        let refused = client
            .connection
            .send(init(&inside))
            .await
            .expect_err("refused");
        assert!(
            refused.message.contains("inside the repository at")
                && refused.message.contains("a repository of its own"),
            "{refused:?}"
        );
        assert!(!repo.join("bots").exists());
        std::fs::create_dir_all(repo.join("docs")).expect("a directory");
        client
            .connection
            .send(init(&repo.join("docs")))
            .await
            .expect_err("refused");
        assert!(!repo.join("docs/AGENTS.md").exists());
    }

    /// One of the files there already: none is written, and nothing committed.
    #[tokio::test]
    async fn a_file_there_already_leaves_them_all_unwritten() {
        let world = World::new();
        let daemon = world.daemon(false);
        let client = world.client(&daemon).await;
        let home = world.cwd().join("odin");
        std::fs::create_dir_all(&home).expect("a directory");
        std::fs::write(home.join("CLAUDE.md"), "my own\n").expect("a file");
        let made = client
            .connection
            .send(init(&home))
            .await
            .expect("repos/init");
        assert_eq!(
            (made.initialized, made.files),
            (
                true,
                Some(FilesMade::Kept {
                    file: "CLAUDE.md".into()
                })
            )
        );
        assert!(!home.join("AGENTS.md").exists());
        assert_eq!(
            std::fs::read_to_string(home.join("CLAUDE.md")).expect("kept"),
            "my own\n"
        );
        let log = std::process::Command::new("git")
            .arg("-C")
            .arg(&home)
            .args(["rev-parse", "--verify", "HEAD"])
            .envs(ISOLATED_GIT.iter().copied())
            .output()
            .expect("git runs");
        assert!(!log.status.success(), "nothing committed");
    }

    /// Paths outside the directory, a relative directory and files without a message are
    /// refused, and nothing is made.
    #[tokio::test]
    async fn what_isnt_within_the_directory_is_refused() {
        let world = World::new();
        let daemon = world.daemon(false);
        let client = world.client(&daemon).await;
        let home = world.cwd().join("odin");
        for wrong in [
            "../escape.md",
            "/tmp/escape.md",
            "notes/../../escape.md",
            ".git/config",
        ] {
            let mut request = init(&home);
            request.files[1].path = wrong.into();
            let refused = client.connection.send(request).await.expect_err("refused");
            assert!(
                refused.message.contains("within the directory"),
                "{wrong}: {refused:?}"
            );
        }
        let relative = client
            .connection
            .send(init(Path::new("bots/odin")))
            .await
            .expect_err("refused");
        assert!(
            relative.message.contains("isn't a whole path"),
            "{relative:?}"
        );
        let silent = client
            .connection
            .send(InitRepositoryRequest {
                message: " ".to_owned(),
                ..init(&home)
            })
            .await
            .expect_err("refused");
        assert!(silent.message.contains("message"), "{silent:?}");
        assert!(!home.exists());
    }

    /// `~` is the Host's home, as a client on another computer names a directory there.
    #[tokio::test]
    async fn a_tilde_is_under_the_hosts_home() {
        let world = World::new();
        let home = world.cwd().join("home");
        std::fs::create_dir_all(&home).expect("a home");
        let mut config = world.config(false);
        config.home = Some(home.clone());
        let daemon = Daemon::new(config);
        let client = world.client(&daemon).await;
        let made = client
            .connection
            .send(init(Path::new("~/bots/odin")))
            .await
            .expect("repos/init");
        assert_eq!(
            made.path,
            home.join("bots/odin").canonicalize().expect("made")
        );
        assert_eq!(made.files, Some(FilesMade::Committed));
    }

    /// Without a name and email for git to commit as, the files are written but not committed.
    #[tokio::test]
    async fn without_an_identity_the_files_stay_uncommitted() {
        let world = World::new();
        let mut config = world.config(false);
        let mut environment = config.environment.get();
        environment.vars.retain(|name, _| {
            !name.starts_with("GIT_AUTHOR") && !name.starts_with("GIT_COMMITTER")
        });
        config.environment = environment.into();
        let daemon = Daemon::new(config);
        let client = world.client(&daemon).await;
        let home = world.cwd().join("odin");
        let made = client
            .connection
            .send(init(&home))
            .await
            .expect("repos/init");
        let Some(FilesMade::Uncommitted { why }) = made.files else {
            panic!("uncommitted: {made:?}");
        };
        assert!(why.contains("user.name"), "{why}");
        assert!(home.join("AGENTS.md").is_file() && home.join("CLAUDE.md").is_file());
    }
}

/// Sessions and their layouts (WVE-202).
mod sessions {
    use pretty_assertions::assert_eq;
    use serde_json::json;

    use weave_host_protocol::sessions::FEATURE as SESSIONS_FEATURE;
    use weave_host_protocol::sessions::GetSessionRequest;
    use weave_host_protocol::sessions::ListSessionsRequest;
    use weave_host_protocol::sessions::Session;
    use weave_host_protocol::sessions::SetSessionRequest;
    use weave_host_protocol::sessions::UnwatchSessionsRequest;
    use weave_host_protocol::sessions::WatchSessionsRequest;

    use super::*;

    /// A layout with one tab showing `block`.
    fn layout(block: &str) -> serde_json::Value {
        json!({
            "version": 2,
            "tabs": [{"id": "tab-1", "root": {"kind": "block", "id": block, "type": "weave.thread"}}],
        })
    }

    fn set(
        directory: &Path,
        layout: serde_json::Value,
        if_revision: Option<u64>,
    ) -> SetSessionRequest {
        SetSessionRequest {
            directory: directory.to_path_buf(),
            layout,
            if_revision,
        }
    }

    impl TestClient {
        /// The next Session notification, past whatever else comes.
        async fn session_event(&mut self) -> HostEvent {
            loop {
                let event = self.next().await;
                if matches!(
                    event,
                    HostEvent::SessionUpdated(_) | HostEvent::SessionEnded(_)
                ) {
                    return event;
                }
            }
        }

        async fn updated(&mut self) -> Session {
            match self.session_event().await {
                HostEvent::SessionUpdated(updated) => updated.session,
                other => panic!("expected sessions/updated, got {other:?}"),
            }
        }

        /// Whether a Session notification comes soon.
        async fn hears_of_a_session(&mut self) -> bool {
            tokio::time::timeout(Duration::from_millis(300), self.session_event())
                .await
                .is_ok()
        }

        async fn sessions(&self) -> Vec<Session> {
            self.connection
                .send(ListSessionsRequest {})
                .await
                .expect("sessions/list")
                .sessions
        }

        async fn session(&self, directory: &Path) -> Result<Session, Error> {
            self.connection
                .send(GetSessionRequest {
                    directory: directory.to_path_buf(),
                })
                .await
                .map(|response| response.session)
        }
    }
    #[tokio::test]
    async fn two_clients_set_get_and_watch_a_session_and_the_newest_write_wins() {
        let world = World::new();
        let repo = world.repository();
        let app = repo.join("app");
        std::fs::create_dir(&app).expect("a subdirectory");
        let daemon = world.daemon(false);
        let mut mac = world.client(&daemon).await;
        let mut ipad = world.client(&daemon).await;
        assert!(
            mac.connection
                .hello()
                .features
                .iter()
                .any(|feature| feature == SESSIONS_FEATURE)
        );

        // One watches every Session, the other the one its subdirectory is in, which has none
        // yet.
        let all = mac
            .connection
            .send(WatchSessionsRequest::default())
            .await
            .expect("sessions/watch");
        assert_eq!((all.directory, all.sessions), (None, Vec::new()));
        let one = ipad
            .connection
            .send(WatchSessionsRequest {
                directory: Some(app.clone()),
            })
            .await
            .expect("sessions/watch");
        assert_eq!(one.directory, Some(repo.clone()));
        assert!(one.sessions.is_empty());
        assert!(errors::is(
            &ipad.session(&app).await.expect_err("no Session yet"),
            errors::NO_SESSION
        ));

        // The first write makes the Session, at the worktree, and both hear it.
        let first = mac
            .connection
            .send(set(&app, layout("a"), Some(0)))
            .await
            .expect("sessions/set")
            .session;
        assert_eq!(first.directory, repo);
        assert_eq!(first.revision, 1);
        assert_eq!(first.layout, Some(layout("a")));
        assert_eq!(
            first.git.as_ref().and_then(|git| git.branch.as_deref()),
            Some("main")
        );
        assert_eq!(mac.updated().await, first);
        assert_eq!(ipad.updated().await, first);
        assert_eq!(ipad.session(&repo).await.expect("sessions/get"), first);

        // A write from a revision that's gone is refused, saying the current one.
        let stale = ipad
            .connection
            .send(set(&repo, layout("b"), Some(0)))
            .await
            .expect_err("a stale revision");
        assert!(errors::is(&stale, errors::REVISION_CONFLICT));
        assert_eq!(stale.data, Some(json!({"revision": 1})));

        // Without one, the newest write wins, under the next revision.
        let second = ipad
            .connection
            .send(set(&repo, layout("b"), None))
            .await
            .expect("sessions/set")
            .session;
        assert_eq!(second.revision, 2);
        assert_eq!(mac.updated().await, second);
        assert_eq!(ipad.updated().await, second);
        assert_eq!(mac.session(&app).await.expect("sessions/get"), second);

        // Listed, without the layout.
        let listed = mac.sessions().await;
        assert_eq!(
            listed,
            vec![Session {
                layout: None,
                ..second.clone()
            }]
        );

        // Revisions only go up, and one that stops watching hears no more.
        ipad.connection
            .send(UnwatchSessionsRequest {
                directory: Some(repo.clone()),
            })
            .await
            .expect("sessions/unwatch");
        let third = mac
            .connection
            .send(set(&repo, layout("c"), Some(2)))
            .await
            .expect("sessions/set")
            .session;
        assert_eq!(third.revision, 3);
        assert_eq!(mac.updated().await.revision, 3);
        assert!(!ipad.hears_of_a_session().await);

        // A layout past the limit is refused.
        let huge = json!({"version": 2, "tabs": [], "padding": "x".repeat(1024 * 1024)});
        assert!(mac.connection.send(set(&repo, huge, None)).await.is_err());
        assert_eq!(mac.session(&repo).await.expect("sessions/get").revision, 3);
    }

    #[tokio::test]
    async fn a_session_survives_a_host_restart() {
        let world = World::new();
        let dir = world.cwd();
        let kept = {
            let daemon = world.daemon(true);
            let client = world.client(&daemon).await;
            client
                .connection
                .send(set(&dir, layout("a"), None))
                .await
                .expect("sessions/set");
            let kept = client
                .connection
                .send(set(&dir, layout("b"), Some(1)))
                .await
                .expect("sessions/set")
                .session;
            daemon.shutdown().await;
            kept
        };

        let daemon = world.daemon(true);
        let client = world.client(&daemon).await;
        assert_eq!(client.session(&dir).await.expect("sessions/get"), kept);
        let next = client
            .connection
            .send(set(&dir, layout("c"), Some(2)))
            .await
            .expect("sessions/set")
            .session;
        assert_eq!(next.revision, 3);
        assert_eq!(next.created_at, kept.created_at);
    }
}
#[tokio::test]
async fn repos_clone_clones_with_progress_and_refuses_bad_destinations() {
    use weave_host_protocol::worktrees::CloneCredential;
    use weave_host_protocol::worktrees::CloneRepositoryRequest;
    use weave_host_protocol::worktrees::REPOS_CLONE_FEATURE;

    let world = World::new();
    let home = world.dir.path().join("home");
    std::fs::create_dir_all(&home).expect("home");

    // Make a real bare git repository with one commit.
    let origin = world.dir.path().join("origin.git");
    let seed = world.dir.path().join("seed");
    let git_ok = |dir: &Path, args: &[&str]| {
        let out = std::process::Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(args)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .output()
            .expect("git");
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    };
    std::fs::create_dir_all(&origin).expect("origin");
    git_ok(&origin, &["init", "--bare", "-b", "main"]);
    std::fs::create_dir_all(&seed).expect("seed");
    git_ok(&seed, &["init", "-b", "main"]);
    git_ok(&seed, &["config", "user.name", "Test"]);
    git_ok(&seed, &["config", "user.email", "test@example.com"]);
    std::fs::write(seed.join("README.md"), "hello\n").expect("readme");
    git_ok(&seed, &["add", "README.md"]);
    git_ok(&seed, &["commit", "-m", "init"]);
    git_ok(
        &seed,
        &["remote", "add", "origin", origin.to_str().expect("utf8")],
    );
    git_ok(&seed, &["push", "origin", "main"]);

    let mut config = world.config(false);
    config.home = Some(home.clone());
    config.projects_root = Some(PathBuf::from("~/code"));
    let daemon = Daemon::new(config);
    let mut client = world.client(&daemon).await;

    assert!(
        client
            .connection
            .hello()
            .features
            .iter()
            .any(|feature| feature == REPOS_CLONE_FEATURE)
    );
    assert_eq!(
        client.connection.hello().host.projects_root,
        Some(home.join("code"))
    );

    let origin_url = format!("file://{}", origin.display());
    let cloned = client
        .connection
        .send(CloneRepositoryRequest {
            clone_id: Some("cl-1".to_owned()),
            url: origin_url.clone(),
            path: PathBuf::from("~/repos/demo"),
            credential: None,
        })
        .await
        .expect("repos/clone");
    let expected_path = home.join("repos/demo").canonicalize().expect("canonical");
    assert_eq!(cloned.path, expected_path);
    assert_eq!(cloned.branch.as_deref(), Some("main"));
    assert_eq!(
        std::fs::read_to_string(expected_path.join("README.md")).expect("cloned readme"),
        "hello\n"
    );

    let mut saw_progress = false;
    while let Ok(event) = client.events.try_recv() {
        if let HostEvent::CloneProgress(progress) = event
            && progress.clone_id == "cl-1"
        {
            saw_progress = true;
        }
    }
    assert!(saw_progress, "expected repos/cloneProgress notifications");

    // Refuses cloning into a non-empty existing directory.
    let err = client
        .connection
        .send(CloneRepositoryRequest {
            clone_id: None,
            url: origin_url.clone(),
            path: PathBuf::from("~/repos/demo"),
            credential: None,
        })
        .await
        .expect_err("non-empty dir refused");
    assert!(err.message.contains("inside the repository") || err.message.contains("isn't empty"));

    // Refuses cloning inside an existing repository.
    let err = client
        .connection
        .send(CloneRepositoryRequest {
            clone_id: None,
            url: origin_url.clone(),
            path: PathBuf::from("~/repos/demo/nested"),
            credential: None,
        })
        .await
        .expect_err("nested inside repo refused");
    assert!(err.message.contains("inside the repository"));

    // Refuses credentials over non-https URLs.
    let err = client
        .connection
        .send(CloneRepositoryRequest {
            clone_id: None,
            url: origin_url,
            path: PathBuf::from("~/repos/other"),
            credential: Some(CloneCredential {
                username: "x-access-token".to_owned(),
                password: "secret".to_owned(),
            }),
        })
        .await
        .expect_err("non-https credential refused");
    assert!(err.message.contains("https://"));

    // Failed clone cleans up newly created destination.
    let missing = home.join("repos/does-not-exist");
    let _ = client
        .connection
        .send(CloneRepositoryRequest {
            clone_id: None,
            url: format!("file://{}/no-such-repo.git", world.dir.path().display()),
            path: missing.clone(),
            credential: None,
        })
        .await
        .expect_err("missing origin fails");
    assert!(!missing.exists(), "partial clone dir cleaned up");
}

impl TestClient {
    async fn next(&mut self) -> HostEvent {
        tokio::time::timeout(WAIT, self.events.recv())
            .await
            .expect("event deadline")
            .expect("connection")
    }
}

#[tokio::test]
async fn the_host_serves_machines_without_an_agent_runtime() {
    let world = World::new();
    let daemon = world.daemon(false);
    let client = world.client(&daemon).await;
    let host = &client.connection;
    assert!(
        !host
            .hello()
            .features
            .iter()
            .any(|f| f == weave_host_protocol::threads::RUNTIME_V1)
    );
    let error = host
        .send(weave_host_protocol::threads::ListThreadsRequest::default())
        .await
        .expect_err("retired");
    assert_eq!(
        error.code,
        agent_client_protocol::ErrorCode::METHOD_NOT_FOUND
    );
    let create = weave_host_protocol::threads::CreateThreadRequest {
        agent_id: "retired".into(),
        cwd: world.cwd(),
        additional_directories: vec![],
        mode: None,
        policy: None,
        trace: false,
        labels: vec![],
    };
    let error = host.send(create).await.expect_err("no agent creation");
    assert_eq!(
        error.code,
        agent_client_protocol::ErrorCode::METHOD_NOT_FOUND
    );
    host.send(weave_host_protocol::host::StatusRequest {})
        .await
        .expect("machine is still reachable");
}
