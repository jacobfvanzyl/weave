#![cfg(test)]
#![cfg(feature = "cli")]

use std::env;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::process::Command;
use std::process::Output;

use anyhow::Result;
use serde_json::Value;
use tempfile::tempdir;

fn command(root: &Path, binary: &str) -> Command {
    let mut cmd = Command::new(binary);
    let home = root.parent().unwrap();
    cmd.current_dir(root)
        .env_clear()
        .env("PATH", env::var_os("PATH").unwrap())
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("HOME", home)
        .env("WEAVE_PROJECTS_HOME", home.join("private"));
    cmd
}

fn run(root: &Path, args: &[&str], success: bool) -> Output {
    let out = command(root, env!("CARGO_BIN_EXE_weave-projects"))
        .arg("--json")
        .args(args)
        .output()
        .unwrap();
    assert_eq!(out.status.success(), success, "{args:?}: {out:?}");
    if !success {
        assert!(out.stdout.is_empty());
        assert!(!out.stderr.is_empty());
    }
    out
}

fn json(root: &Path, args: &[&str]) -> Value {
    serde_json::from_slice(&run(root, args, true).stdout).unwrap()
}

#[test]
fn restart_selection_and_file_history_from_real_processes() -> Result<()> {
    let temp = tempdir()?;
    let root = temp.path().join("repo");
    fs::create_dir(&root)?;
    let init = json(&root, &["init", "--name", "Demo"]);
    let main = init["selectedTree"].as_str().unwrap();
    assert_eq!(init["catalogue"]["defaultTree"], main);
    assert_eq!(json(&root, &["list"])[0], init);
    run(&root, &["branch", "topic", "--create"], false);
    fs::write(root.join("draft"), "initial")?;
    json(&root, &["checkpoint"]);
    let adopted = json(&root, &["git-init"]);
    assert_eq!(adopted["catalogue"]["kind"], "git");
    assert_eq!(adopted["catalogue"]["id"], init["catalogue"]["id"]);
    assert_eq!(adopted["selectedTree"], main);
    assert!(!root.join(".git/index").exists());
    for args in [
        vec!["add", "draft"],
        vec![
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=test@example.invalid",
            "commit",
            "-qm",
            "base",
        ],
    ] {
        assert!(command(&root, "git").args(args).status()?.success());
    }
    let hook = root.join(".git/hooks/post-checkout");
    fs::create_dir_all(hook.parent().unwrap())?;
    fs::write(&hook, "#!/bin/sh\ntouch unexpected-hook\n")?;
    fs::set_permissions(&hook, fs::Permissions::from_mode(0o755))?;
    fs::write(root.join("draft"), "pending")?;
    fs::write(root.join("extra"), "mine")?;
    run(&root, &["branch", "missing"], false);
    run(&root, &["branch", "../invalid", "--create"], false);
    assert_eq!(json(&root, &["list"])[0], adopted);
    let other = json(&root, &["branch", "topic/new", "--create"]);
    let selected = other["selectedTree"].as_str().unwrap();
    assert_ne!(selected, main);
    assert_eq!(other["catalogue"]["defaultTree"], main);
    assert_eq!(
        other["catalogue"]["placement"]["trees"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    let dir = Path::new(
        other["replicas"][selected]["directory"]["path"]
            .as_str()
            .unwrap(),
    );
    assert!(!dir.join("unexpected-hook").exists());
    assert_eq!(fs::read(dir.join("draft"))?, b"initial");
    assert_eq!(fs::read(root.join("draft"))?, b"pending");
    assert_eq!(fs::read(root.join("extra"))?, b"mine");
    fs::write(dir.join("extra"), "different")?;
    assert_eq!(json(&root, &["init"]), other);
    assert_eq!(json(&root, &["inspect"])["containingTree"], main);
    assert_eq!(json(dir, &["discover"])["project"], other);
    assert_eq!(json(&root, &["select", main])["selectedTree"], main);
    assert_eq!(
        json(&root, &["branch", "topic/new"])["selectedTree"],
        selected
    );
    assert_eq!(json(&root, &["history"]).as_array().unwrap().len(), 3);
    assert_eq!(run(&root, &["read", "2", "draft"], true).stdout, b"initial");
    assert_eq!(run(&root, &["read", "3", "extra"], true).stdout, b"mine");
    assert_eq!(run(dir, &["read", "2", "extra"], true).stdout, b"different");
    run(&root, &["read", "0", "draft"], false);
    run(&root, &["read", "3", "../draft"], false);
    Ok(())
}

#[test]
fn git_ignores_and_private_names_never_enter_the_object_store() -> Result<()> {
    let tmp = tempdir()?;
    let root = tmp.path().join("existing");
    fs::create_dir(&root)?;
    assert!(
        command(&root, "git")
            .args(["init", "-qb", "main"])
            .status()?
            .success()
    );
    fs::write(
        tmp.path().join(".gitconfig"),
        "[core]\n excludesFile = ~/global-ignore\n",
    )?;
    fs::write(tmp.path().join("global-ignore"), "global-only\n")?;
    fs::write(root.join(".gitignore"), "ignored\ntracked\n")?;
    fs::write(root.join("tracked"), b"tracked")?;
    assert!(
        command(&root, "git")
            .args(["add", "-f", "tracked"])
            .status()?
            .success()
    );
    fs::create_dir(root.join("node_modules"))?;
    let excluded = [
        "ignored",
        "global-only",
        ".ENV.local",
        ".git/private",
        "node_modules/file",
        "secret.pem",
    ];
    for path in excluded {
        fs::write(root.join(path), "DO-NOT-CAPTURE")?;
    }
    fs::write(root.join("visible"), [0, 1, 255])?;
    json(&root, &["init"]);
    assert_eq!(
        run(&root, &["read", "1", "visible"], true).stdout,
        [0, 1, 255]
    );
    assert_eq!(
        run(&root, &["read", "1", "tracked"], true).stdout,
        b"tracked"
    );
    for path in excluded {
        run(&root, &["read", "1", path], false);
    }
    for entry in fs::read_dir(tmp.path().join("private/objects"))? {
        assert_ne!(fs::read(entry?.path())?, b"DO-NOT-CAPTURE");
    }
    Ok(())
}

#[test]
fn concurrent_initialization_agrees_on_one_project_without_git() -> Result<()> {
    let tmp = tempdir()?;
    let root = tmp.path().join("plain");
    fs::create_dir(&root)?;
    let mut children = vec![];
    for _ in 0..4 {
        children.push(
            command(&root, env!("CARGO_BIN_EXE_weave-projects"))
                .env("PATH", "/no-tools")
                .args(["init", "--json"])
                .stdout(std::process::Stdio::piped())
                .spawn()?,
        );
    }
    let expected = json(&root, &["init"]);
    for child in children {
        let output = child.wait_with_output()?;
        assert!(output.status.success());
        assert_eq!(serde_json::from_slice::<Value>(&output.stdout)?, expected);
    }
    assert_eq!(json(&root, &["list"]).as_array().unwrap().len(), 1);
    Ok(())
}
