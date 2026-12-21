//! Per-device supervision of private PandoFS folder attachments. A durable
//! registration precedes the first write. Only this native surface can pick
//! a working directory, install a login item or acknowledge a conflict.
use anyhow::Context as _;
use anyhow::Result;
use anyhow::bail;
use anyhow::ensure;
use serde::Deserialize;
use serde_json::Value;
use serde_json::json;

use super::Project;
use super::folder;
use super::ledger;
use registry::Pair;
use selection::Review;

mod compare;
mod engine;
mod guard;
mod registry;
mod rescue;
mod schedule;
mod selection;
mod tracking;

pub(super) use engine::Worktree;
pub use selection::preview;
pub(super) use tracking::Selection;
pub(super) use tracking::manifest_root;

pub(super) fn check_worktree(project: &Project, root: &std::path::Path) -> Result<()> {
    schedule::available(false)?;
    selection::protect(root)?;
    registry::admit(project, root)
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum Action {
    Status {
        #[serde(default)]
        refresh: bool,
    },
    Attach {
        approval: String,
    },
    Compare {
        attachment: String,
        conflict: String,
    },
    Control {
        attachment: String,
        step: Step,
    },
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum Step {
    Pause,
    Resume,
    Retry,
    Detach,
    Reattach,
    Resolve { conflict: String, choice: Choice },
    Preserve { version: String },
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Choice {
    Local,
    Remote,
}

pub fn active(project: &Project) -> Result<String> {
    registry::active(project)
}
pub fn reviewed_folder(project: &Project, id: &str) -> Result<std::path::PathBuf> {
    Ok(Review::read(project, id)?.root)
}

pub async fn run(project: Project, action: Action) -> Result<Value> {
    tokio::task::spawn_blocking(move || {
        project.still_paired()?;
        match action {
            Action::Status { refresh } => return status(&project, refresh),
            Action::Attach { approval } => attach(&project, &approval)?,
            Action::Compare {
                attachment,
                conflict,
            } => return compare::read(&project, &attachment, &conflict),
            Action::Control { attachment, step } => control(&project, &attachment, step)?,
        }
        status(&project, false)
    })
    .await?
}

/// A login item cannot change the attachment, pause state or conflict choices.
pub async fn tick(project: Project, id: String) -> Result<()> {
    tokio::task::spawn_blocking(move || {
        let pair = Pair::load(&project, &id)?;
        if !pair.due() {
            return Ok(());
        }
        let Ok(_guard) = ledger::lock(&registry::dir()?, &id) else {
            return Ok(());
        };
        let mut pair = Pair::load(&project, &id)?;
        if !pair.due() {
            return Ok(());
        }
        let review = Review::read(&project, &id)?;
        pair.matches(&review)?;
        let started = crate::paired::now_ms();
        let result = reconcile(&project, &mut pair, &review);
        if result.is_ok() && pair.snapshot["state"] == "clean" {
            // Large, idle trees can spend seconds hashing. Keep their idle
            // duty cycle bounded instead of driving scans back to back.
            let now = crate::paired::now_ms();
            let elapsed = now.saturating_sub(started);
            if elapsed > 3000 {
                pair.retry_at = Some(now + (elapsed * 4).min(300_000));
            }
        }
        finish(&project, &mut pair, &review, result)
    })
    .await?
}

fn status(project: &Project, refresh: bool) -> Result<Value> {
    let root = registry::dir()?;
    let mut views = Vec::new();
    for registered in registry::list(project)? {
        let id = &registered.attachment;
        let Ok(_guard) = ledger::lock(&root, id) else {
            views.push(registered.view(true)?);
            continue;
        };
        let mut pair = Pair::load(project, id)?;
        if refresh && pair.initialized {
            let review = Review::read(project, id)?;
            match engine::run(project, id, &review, json!({"kind":"status"})) {
                Ok(value) => {
                    pair.observe(value, false)?;
                    pair.save()?;
                }
                Err(e) => {
                    let mut value = pair.view(false)?;
                    value["error"] = json!(format!("Local inspection failed. {e:#}"));
                    views.push(value);
                    continue;
                }
            }
        }
        views.push(pair.view(false)?);
    }
    Ok(json!({"kind":"status","project":project.id(),"attachments":views}))
}

fn attach(project: &Project, id: &str) -> Result<()> {
    let review = Review::read(project, id)?;
    let root = registry::dir()?;
    let _guard = ledger::lock(&root, id)?;
    if root.join(format!("{id}.pair")).try_exists()? {
        let pair = Pair::load(project, id)?;
        ensure!(
            !pair.detached,
            "This attachment has been detached. Check sync status."
        );
        // An approval is single-use. In particular replay cannot unpause.
        return Ok(());
    }
    schedule::available(review.automatic)?;
    review.verify()?;
    let head = tokio::runtime::Handle::current().block_on(folder::head(project))?;
    ensure!(
        &head == review.observed(),
        "The Project advanced before approval. Preview the folder again."
    );
    project.still_paired()?;
    let mut pair = Pair::new(project, id, &review);
    {
        let _registry = ledger::lock(&root, "register")?;
        registry::admit(project, &review.root)?;
        pair.save()?;
    }
    let result = start(project, &mut pair, &review);
    finish(project, &mut pair, &review, result)
}

fn start(project: &Project, pair: &mut Pair, review: &Review) -> Result<()> {
    // Persist before registering. If setup fails, explicit resume retries
    // this same attachment instead of creating a second journal.
    if let Err(error) = schedule::set(pair, true) {
        pair.paused = true;
        return Err(error);
    }
    let root = registry::dir()?;
    let stop = root.join(format!("{}.pause", pair.attachment));
    if stop.try_exists()? {
        std::fs::remove_file(stop)?;
        std::fs::File::open(root)?.sync_all()?;
    }
    pair.paused = false;
    pair.save()?;
    reconcile(project, pair, review)
}

fn reconcile(project: &Project, pair: &mut Pair, review: &Review) -> Result<()> {
    project.still_paired()?;
    ensure!(
        !pair.detached && !pair.paused,
        "Resume this attachment before syncing."
    );
    if !pair.initialized && !review.state.try_exists()? {
        review.verify()?;
        let request =
            json!({"kind":"attach","filter":review.filter,"mode":review.mode,"base":review.base});
        let value = engine::run(project, &pair.attachment, review, request)?;
        pair.observe(value, true)?;
        // A matching import can be older than the reviewed tip. Attach
        // establishes their common base. Fetch the reviewed advance now,
        // even on a manual attachment, without resubmitting the approval.
        if pair.snapshot["state"] != "dirty"
            || pair.snapshot["dirty"] != false
            || pair.snapshot["base"] == pair.snapshot["head"]
        {
            return Ok(());
        }
        pair.save()?;
        project.still_paired()?;
    }
    let request = json!({"kind":"sync","treeHint":project.id(),"browse":true});
    let value = engine::run(project, &pair.attachment, review, request)?;
    pair.observe(value, true)
}

fn control(project: &Project, id: &str, step: Step) -> Result<()> {
    let review = Review::read(project, id)?;
    let root = registry::dir()?;
    let _guard = if matches!(step, Step::Pause) {
        // Fence the next signed page first. Let any in-flight call finish
        // and the engine checkpoint it before unloading the job.
        Pair::load(project, id)?.matches(&review)?;
        ledger::save(&root.join(format!("{id}.pause")), &true)?;
        ledger::wait_for_pause(&root, id)?
    } else {
        ledger::lock(&root, id)
            .context("A sync pass is running. Pause it or retry when it finishes.")?
    };
    let mut pair = Pair::load(project, id)?;
    pair.matches(&review)?;
    if matches!(step, Step::Pause | Step::Detach) {
        // Fence login jobs before unloading. Detach can still be refused
        // by a pending publication or a late save. Leave the pair paused.
        pair.paused = true;
        pair.retry_at = None;
        pair.save()?;
        schedule::set(&pair, false)?;
        if matches!(step, Step::Pause) || pair.detached {
            return Ok(());
        }
    }
    if matches!(step, Step::Reattach) {
        let _registry = ledger::lock(&root, "register")?;
        ensure!(
            pair.detached && pair.initialized,
            "Choose a retained folder to reattach."
        );
        ensure!(
            !registry::list(project)?.iter().any(|p| !p.detached),
            "Detach the current folder before reattaching another."
        );
        let value = engine::run(project, id, &review, json!({"kind":"reattach"}))?;
        pair.observe(value, false)?;
        pair.save()?;
    } else if pair.detached {
        bail!("Reattach the original folder first.");
    }
    let result = (|| -> Result<()> {
        match step {
            Step::Pause => Ok(()),
            Step::Resume | Step::Reattach => start(project, &mut pair, &review),
            Step::Retry => reconcile(project, &mut pair, &review),
            Step::Detach => {
                if !pair.initialized && !review.state.try_exists()? {
                    // No private state or working-file change was ever installed.
                    pair.detached = true;
                } else {
                    let value = engine::run(project, id, &review, json!({"kind":"detach"}))?;
                    pair.observe(value, false)?;
                    ensure!(pair.detached, "Unable to detach. Keep both folders.");
                }
                pair.success();
                Ok(())
            }
            Step::Resolve { conflict, choice } => {
                ensure!(
                    !pair.paused && ledger::valid(&conflict),
                    "Resume and choose the exact conflict first."
                );
                let choice = match choice {
                    Choice::Local => "local",
                    Choice::Remote => "remote",
                };
                let value = engine::run(
                    project,
                    id,
                    &review,
                    json!({"kind":"resolve","conflict":conflict,"choice":choice}),
                )?;
                pair.observe(value, true)
            }
            Step::Preserve { version } => {
                let value = rescue::preserve(project, &mut pair, &review, &version)?;
                pair.observe(value, false)?;
                pair.success();
                Ok(())
            }
        }
    })();
    finish(project, &mut pair, &review, result)
}

fn finish(project: &Project, pair: &mut Pair, review: &Review, result: Result<()>) -> Result<()> {
    if let Err(error) = &result {
        // A failed response can follow a successful commit. Inspect offline
        // for the pending state and late writes. Do not initiate a new upload.
        if review.state.try_exists().unwrap_or(false)
            && let Ok(snapshot) =
                engine::run(project, &pair.attachment, review, json!({"kind":"status"}))
        {
            pair.observe(snapshot, false)?;
        }
        pair.fail(error);
    }
    pair.save()?;
    result
}
