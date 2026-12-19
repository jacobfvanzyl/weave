//! An opt-in login job per attachment. Each invocation performs at most one
//! reconciliation. launchd coalesces missed intervals while sleeping or busy.
//! Private paths, URLs and pairing material stay out of the job arguments.
use std::os::unix::fs::MetadataExt as _;
use std::path::Path;
use std::path::PathBuf;

use anyhow::Context as _;
use anyhow::Result;
use anyhow::ensure;

use super::registry::Pair;

fn home() -> Result<PathBuf> {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .context("Cannot identify this user's home directory.")
}

fn executable(path: &Path) -> Result<()> {
    let meta = path.symlink_metadata().with_context(|| {
        format!(
            "Install the matching Weave CLI and sync engine at {}.",
            path.display()
        )
    })?;
    ensure!(
        meta.is_file()
            && meta.mode() & 0o022 == 0
            && meta.mode() & 0o100 != 0
            && (meta.uid() == rustix::process::geteuid().as_raw() || meta.uid() == 0),
        "The sync program must be an owner-controlled executable."
    );
    Ok(())
}

pub(super) fn engine() -> Result<PathBuf> {
    let here = std::env::current_exe()?;
    let local = here.with_file_name("weave-sync-engine");
    let path = if local.try_exists()? {
        local
    } else {
        home()?.join(".local/bin/weave-sync-engine")
    };
    executable(&path)?;
    Ok(path)
}

pub(super) fn available(automatic: bool) -> Result<()> {
    engine()?;
    if automatic {
        ensure!(
            cfg!(target_os = "macos"),
            "Use preview --manual outside macOS."
        );
        for file in ["weave", "weave-sync-engine"] {
            executable(&home()?.join(".local/bin").join(file))?;
        }
    }
    Ok(())
}

pub(super) fn set(pair: &Pair, start: bool) -> Result<()> {
    if !pair.automatic {
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    {
        mac::set(pair, start)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = start;
        anyhow::bail!("This attachment uses the Mac login service.")
    }
}

#[cfg(target_os = "macos")]
mod mac {
    use super::Pair;
    use super::home;
    use anyhow::Context as _;
    use anyhow::Result;
    use anyhow::ensure;
    use std::fs;
    use std::io::Write as _;
    use std::path::Path;
    use std::process::Command;

    fn xml(path: &Path) -> Result<String> {
        let raw = path.to_str().context("Use a UTF-8 installation path.")?;
        ensure!(
            path.is_absolute() && !raw.chars().any(char::is_control),
            "Unsupported installation path."
        );
        Ok(raw
            .replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;"))
    }
    fn job(cli: &Path, state: &Path, label: &str, project: &str, id: &str) -> Result<String> {
        // Both the Project and attachment identifiers are validated locally.
        ensure!(
            crate::download::valid_project(project) && crate::project::ledger::valid(id),
            "Invalid sync job."
        );
        let cli = xml(cli)?;
        let state = xml(state)?;
        Ok(format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>{label}</string>
<key>ProgramArguments</key><array>
<string>{cli}</string><string>projects</string><string>sync</string>
<string>{project}</string><string>tick</string><string>{id}</string>
</array>
<key>EnvironmentVariables</key><dict><key>XDG_STATE_HOME</key><string>{state}</string></dict>
<key>ProcessType</key><string>Background</string>
<key>RunAtLoad</key><true/>
<key>StartInterval</key><integer>15</integer>
</dict></plist>
"#
        ))
    }
    fn launch(args: &[&str]) -> Result<bool> {
        Ok(Command::new("/bin/launchctl")
            .args(args)
            .output()?
            .status
            .success())
    }
    pub(super) fn set(pair: &Pair, start: bool) -> Result<()> {
        let home = home()?;
        let cli = home.join(".local/bin/weave");
        let state = crate::paired::dir()?;
        let state = state
            .ancestors()
            .nth(2)
            .context("Invalid device state path.")?;
        let label = format!("com.veezee.weave.sync.{}", pair.attachment);
        let dir = home.join("Library/LaunchAgents");
        let file = dir.join(format!("{label}.plist"));
        let body = job(&cli, state, &label, &pair.project, &pair.attachment)?;
        let domain = format!("gui/{}", rustix::process::geteuid().as_raw());
        let target = format!("{domain}/{label}");
        let exists = file.try_exists()?;
        if exists {
            ensure!(
                file.symlink_metadata()?.is_file() && fs::read(&file)? == body.as_bytes(),
                "The login job differs from this attachment. Review it before continuing."
            );
        }
        let loaded = launch(&["print", &target])?;
        if start {
            super::available(true)?;
            if !exists {
                ensure!(!loaded, "A different sync job is already loaded.");
                fs::create_dir_all(&dir)?;
                let mut temp = tempfile::NamedTempFile::new_in(&dir)?;
                temp.write_all(body.as_bytes())?;
                temp.as_file().sync_all()?;
                temp.persist_noclobber(&file)?;
                fs::File::open(&dir)?.sync_all()?;
            }
            if !loaded {
                ensure!(
                    launch(&[
                        "bootstrap",
                        &domain,
                        file.to_str().context("Invalid job path.")?
                    ])? && launch(&["print", &target])?,
                    "The sync login job is unavailable. Check Login Items and resume sync."
                );
            }
        } else {
            if loaded {
                ensure!(
                    exists && launch(&["bootout", &target])?,
                    "Sync has stopped in Weave. Unable to unload its login job."
                );
            }
            if exists {
                fs::remove_file(file)?;
                fs::File::open(&dir)?.sync_all()?;
            }
        }
        Ok(())
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        #[test]
        fn login_item_exposes_only_program_state_home_and_opaque_ids() {
            let id = "a".repeat(64);
            let text = job(
                Path::new("/Applications/A & B/weave"),
                Path::new("/Users/p/<state>"),
                "com.veezee.weave.sync.test",
                "p-00000000000000000000",
                &id,
            )
            .unwrap();
            assert!(
                text.contains("A &amp; B")
                    && text.contains("&lt;state&gt;")
                    && text.contains("<string>tick</string>")
            );
            assert!(!text.contains("Library/Projects"));
            let mut temp = tempfile::NamedTempFile::new().unwrap();
            temp.write_all(text.as_bytes()).unwrap();
            assert!(
                Command::new("/usr/bin/plutil")
                    .arg("-lint")
                    .arg(temp.path())
                    .status()
                    .unwrap()
                    .success()
            );
        }
    }
}
