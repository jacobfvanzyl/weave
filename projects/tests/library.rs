#![cfg(test)]
use std::fs;
use std::os::unix::fs::MetadataExt;
use std::os::unix::fs::PermissionsExt;
use std::os::unix::fs::symlink;
use std::path::Path;
use std::process::Command;

use anyhow::Result;
use tempfile::tempdir;
use weave_projects::Kind;
use weave_projects::Projects;

fn git(root: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .current_dir(root)
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap())
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .args([
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.invalid",
        ])
        .args(args)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8(out.stdout).unwrap()
}

#[test]
fn empty_then_edited_then_git_keeps_versions_and_identity() -> Result<()> {
    let temp = tempdir()?;
    let home = temp.path().join("private");
    let root = temp.path().join("empty");
    fs::create_dir(&root)?;
    let db = Projects::open(&home)?;
    let start = db.init(&root, Some("Novel"))?;
    let tree = &start.selected_tree;
    assert_eq!(start.catalogue.kind, Kind::Standard);
    assert_eq!(start.catalogue.trees.len(), 1);
    assert_eq!(start.catalogue.placement.trees, std::slice::from_ref(tree));
    assert_eq!(start.replicas[tree].versions.len(), 1);
    assert_eq!(fs::read_dir(&root)?.count(), 0);
    assert!(db.branch(&root, "other", true).is_err());
    assert!(db.select(&root, "other").is_err());
    let nested = root.join("chapter");
    fs::create_dir(&nested)?;
    fs::write(nested.join("draft"), b"draft one")?;
    let second = db.checkpoint(&nested)?;
    assert_eq!(second.replicas[tree].versions.len(), 2);
    assert_eq!(db.checkpoint(&root)?.replicas[tree].versions.len(), 2);
    fs::write(nested.join("draft"), b"draft two")?;
    git(&root, &["init", "-b", "trunk"]);
    assert!(db.checkpoint(&root).is_err());
    let reopened = Projects::open(&home)?;
    let adopted = reopened.init(&root, None)?;
    assert_eq!(adopted.catalogue.kind, Kind::Git);
    assert_eq!(adopted.catalogue.id, start.catalogue.id);
    assert_eq!(adopted.catalogue.placement.id, start.catalogue.placement.id);
    assert_eq!(adopted.catalogue.default_tree, *tree);
    assert_eq!(
        adopted.replicas[tree].versions[..2],
        second.replicas[tree].versions
    );
    assert_eq!(adopted.replicas[tree].versions.len(), 3);
    assert_eq!(reopened.discover(&nested)?.containing_tree, *tree);
    assert!(reopened.branch(&root, "new", true).is_err());
    assert_eq!(reopened.list()?.len(), 1);
    let mut bytes = vec![];
    reopened.read(&root, 2, "chapter/draft", &mut bytes)?;
    assert_eq!(bytes, b"draft one");
    assert_eq!(fs::read(nested.join("draft"))?, b"draft two");
    assert!(!serde_json::to_string(&adopted.catalogue)?.contains(root.to_str().unwrap()));
    Ok(())
}

#[test]
fn adopted_dirty_repository_reuses_existing_worktrees_and_refuses_drift() -> Result<()> {
    let temp = tempdir()?;
    let db = Projects::open(&temp.path().join("private"))?;
    let root = temp.path().join("repo");
    let linked = temp.path().join("other checkout");
    fs::create_dir(&root)?;
    git(&root, &["init", "-b", "main"]);
    fs::write(root.join("f"), "base")?;
    git(&root, &["add", "f"]);
    git(&root, &["commit", "-m", "first"]);
    git(
        &root,
        &[
            "worktree",
            "add",
            "-b",
            "existing",
            linked.to_str().unwrap(),
        ],
    );
    git(&root, &["branch", "another"]);
    fs::write(linked.join("f"), "other dirty")?;
    fs::write(linked.join("extra"), "keep")?;
    fs::write(root.join("f"), "stage")?;
    git(&root, &["add", "f"]);
    fs::write(root.join("f"), "unstaged")?;
    fs::write(root.join("extra"), "untracked")?;
    let index = fs::read(root.join(".git/index"))?;
    let p = db.init(&root, None)?;
    assert_eq!(p.catalogue.trees.len(), 1);
    assert!(db.init(&linked, None).is_err());
    let existing = db.branch(&root, "existing", false)?;
    let id = &existing.selected_tree;
    assert_eq!(existing.replicas[id].directory.path, linked.canonicalize()?);
    let another = db.branch(&root, "another", false)?;
    assert_eq!(another.catalogue.trees.len(), 3);
    assert_eq!(db.branch(&linked, "existing", true)?.selected_tree, *id);
    assert_eq!(fs::read(root.join(".git/index"))?, index);
    assert_eq!(fs::read(root.join("f"))?, b"unstaged");
    assert_eq!(fs::read(root.join("extra"))?, b"untracked");
    assert_eq!(fs::read(linked.join("f"))?, b"other dirty");
    assert_eq!(fs::read(linked.join("extra"))?, b"keep");
    git(&linked, &["switch", "-c", "external"]);
    assert!(db.checkpoint(&linked).is_err());
    assert!(db.branch(&root, "existing", true).is_err());
    assert_eq!(db.discover(&root)?.project.selected_tree, *id);
    assert_eq!(git(&linked, &["branch", "--show-current"]), "external\n");
    Ok(())
}

#[test]
fn rejects_overlap_replacement_insecure_home_and_corrupt_catalogue() -> Result<()> {
    let tmp = tempdir()?;
    let root = tmp.path().join("root");
    let home = tmp.path().join("home");
    fs::create_dir(&root)?;
    fs::set_permissions(&root, fs::Permissions::from_mode(0o755))?;
    assert!(Projects::open(&root).is_err());
    let db = Projects::open(&home)?;
    assert!(db.init(tmp.path(), None).is_err());
    assert!(db.init(&home, None).is_err());
    assert!(db.init(&tmp.path().join("absent"), None).is_err());
    fs::write(root.join("keep"), "existing content")?;
    assert!(db.init(&root.join("keep"), None).is_err());
    fs::create_dir(root.join("nested"))?;
    let p = db.init(&root, None)?;
    assert!(db.init(&root.join("nested"), None).is_err());
    let alias = tmp.path().join("alias");
    symlink(&root, &alias)?;
    assert_eq!(db.init(&alias, None)?.catalogue.id, p.catalogue.id);
    let old = tmp.path().join("old");
    fs::rename(&root, &old)?;
    fs::create_dir(&root)?;
    assert!(db.discover(&root).is_err());
    assert!(db.init(&root, None).is_err());
    assert_eq!(fs::read(old.join("keep"))?, b"existing content");
    let file = home.join(format!("{}.json", p.catalogue.id));
    assert_eq!(file.metadata()?.mode() & 0o077, 0);
    fs::write(&file, b"broken")?;
    assert!(db.init(&root, None).is_err());
    assert_eq!(fs::read(file)?, b"broken");
    Ok(())
}

#[test]
fn failed_capture_or_damaged_object_cannot_silently_replace_history() -> Result<()> {
    let temp = tempdir()?;
    let root = temp.path().join("root");
    let home = temp.path().join("home");
    fs::create_dir(&root)?;
    fs::write(root.join("a"), "bytes")?;
    symlink("../outside", root.join("unsafe"))?;
    let db = Projects::open(&home)?;
    assert!(db.init(&root, None).is_err());
    assert!(db.list()?.is_empty());
    fs::remove_file(root.join("unsafe"))?;
    db.init(&root, None)?;
    for object in fs::read_dir(home.join("objects"))? {
        let object = object?;
        if object.file_name().to_string_lossy().starts_with("b-") {
            fs::write(object.path(), "damage")?;
        }
    }
    let mut bytes = vec![];
    assert!(db.read(&root, 1, "a", &mut bytes).is_err());
    assert!(bytes.is_empty());
    assert!(db.checkpoint(&root).is_err());
    assert_eq!(fs::read(root.join("a"))?, b"bytes");
    Ok(())
}

#[test]
fn refuses_interior_git_paths_bare_repos_and_damaged_metadata() -> Result<()> {
    let tmp = tempdir()?;
    let db = Projects::open(&tmp.path().join("state"))?;
    let repo = tmp.path().join("repo");
    fs::create_dir_all(repo.join("subdir"))?;
    git(&repo, &["init", "-b", "main"]);
    assert!(db.init(&repo.join("subdir"), None).is_err());
    assert!(db.init(&repo.join(".git"), None).is_err());
    let broken = tmp.path().join("broken");
    fs::create_dir(&broken)?;
    fs::write(broken.join(".git"), "invalid")?;
    assert!(db.init(&broken, None).is_err());
    assert!(db.list()?.is_empty());
    Ok(())
}
