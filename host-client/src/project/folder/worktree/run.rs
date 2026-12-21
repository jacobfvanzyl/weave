//! The checkout is the only place that can start an authorized round trip.
//! Keep the lock through both sync passes, including the durable command.
//! A timeout or disconnect retains the attempt and its original key.
use std::path::Path;
use std::time::Duration;
use std::time::Instant;

use anyhow::Context as _;
use anyhow::Result;
use anyhow::bail;
use anyhow::ensure;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use reqwest::header::HeaderValue;
use serde::Deserialize;
use serde::Serialize;
use serde_json::Value;
use serde_json::json;

use super::Authority;
use super::Base;
use super::Checkout;
use super::Project;
use super::Record;
use super::connect;
use super::endpoint;
use super::hash;
use super::ledger;
use super::load;
use super::random;
use super::scan;
use crate::project::sync;

mod downloads;
mod replica;
pub(super) use replica::Replica;

#[derive(Serialize, Deserialize)]
pub(super) struct Run {
    nonce: String,
    branch: String,
    input: Option<Base>,
    id: Option<String>,
}

impl Record {
    fn run_request(&self, attempt: &Run) -> String {
        hash(format!(
            "run {} {}",
            self.origin,
            self.proof(&attempt.nonce)
        ))
    }

    pub(super) fn idle(&self) -> Result<()> {
        if let Some(run) = &self.running {
            bail!(
                "Resume the existing worktree run with weave projects run . --request {}.",
                self.run_request(run)
            );
        }
        Ok(())
    }
}

// Branch switches between separate commands are fine. Never install a
// command's output into another branch, even at the same commit.
fn branch(root: &Path) -> Result<String> {
    let name = scan::git_command(root)
        .args(["symbolic-ref", "--quiet", "HEAD"])
        .output()?;
    let commit = scan::git_command(root)
        .args(["rev-parse", "--verify", "--quiet", "HEAD"])
        .output()?;
    ensure!(
        matches!(name.status.code(), Some(0 | 1))
            && matches!(commit.status.code(), Some(0 | 1))
            && (name.status.success() || commit.status.success()),
        "Unable to identify the checked-out branch."
    );
    Ok(hash([name.stdout, commit.stdout].concat()))
}

pub async fn prepare_run(folder: &Path, origin: &str) -> Result<Value> {
    let (local, mut record) = load(folder, origin)?;
    if let Some(existing) = &record.running {
        let request = record.run_request(existing);
        return Ok(
            json!({"kind":"pending","request":request,"tree":record.project,"id":existing.id,
            "next":format!("Resume weave projects run . --request {request}. Renew the identical weave_worktree_run authorization if needed. Do not start a different command.")}),
        );
    }
    let root = local.root.clone();
    let (tracked, untracked, ignored) = tokio::task::spawn_blocking(move || {
        let counts = scan::run_counts(&root)?;
        Checkout::index_id(&root)?;
        Ok::<_, anyhow::Error>(counts)
    })
    .await??;
    ensure!(
        Checkout::id(&local.root)? == local.id,
        "The Git worktree changed during review."
    );
    let attempt = Run {
        nonce: random()?,
        branch: branch(&local.root)?,
        input: None,
        id: None,
    };
    let request = record.run_request(&attempt);
    record.pending = None;
    record.running = Some(attempt);
    ledger::save(&local.state, &record)?;
    Ok(
        json!({"kind":"prepared","request":request,"tree":record.project,
        "selection":{"tracked":tracked,"untracked":untracked,"ignored":ignored},
        "next":format!("Call weave_worktree_run with this public request, computer and command. Then run weave projects run . --request {request} here. It will sync both ways. Do not also call weave_exec.")}),
    )
}

fn discarded(local: &Checkout, record: &mut Record, request: &str) -> Result<Value> {
    record.running = None;
    ledger::save(&local.state, record)?;
    Ok(json!({"kind":"discarded","request":request,"tree":record.project}))
}

pub async fn run(
    folder: &Path,
    request: &str,
    choice: Option<(&str, &str)>,
    discard: bool,
    report: fn(&Value),
) -> Result<Value> {
    ensure!(
        ledger::valid(request),
        "Use the public request from weave projects run."
    );
    let local = Checkout::lock(folder)?;
    let mut record: Record =
        ledger::read(&local.state).context("Prepare this Git worktree first.")?;
    if let Some(receipt) = &record.completed
        && receipt["request"] == request
    {
        ensure!(
            !discard,
            "Compute already completed this command. Resume to read its receipt."
        );
        return Ok(receipt.clone());
    }
    let attempt = record
        .running
        .as_ref()
        .context("Prepare a worktree run with --origin first.")?;
    ensure!(
        record.run_request(attempt) == request,
        "Use the original worktree and run request."
    );
    if discard {
        ensure!(
            attempt.id.is_none(),
            "Compute accepted this command. Resume the original request."
        );
        if attempt.input.is_none() {
            return discarded(&local, &mut record, request);
        }
    }
    let mut proof = HeaderValue::from_str(&format!("WeaveRun {}", record.proof(&attempt.nonce)))?;
    proof.set_sensitive(true);
    let url = endpoint(&record.origin)?;
    let (mut project, current) = connect(&record, request, Authority::Run(proof), url).await?;
    project.tracker.begin(report);
    if discard {
        // The first launch response could have been lost. Only the job
        // authority can retire this key and fence any delayed submission.
        let result = project
            .call(json!({
                "kind":"command","base":attempt.input,"observe":true,"discard":true
            }))
            .await?;
        ensure!(
            result["kind"] == "discarded",
            "Cannot rule out an accepted command. Resume the original request."
        );
        return discarded(&local, &mut record, request);
    }
    sync::check_worktree(&project, &local.root)?;
    if record.project.as_deref() != Some(project.id()) {
        record.project = Some(project.id().to_owned());
        ledger::save(&local.state, &record)?;
    }
    let choice =
        choice.map(|(conflict, side)| json!({"kind":"resolve","conflict":conflict,"choice":side}));
    let request = request.to_owned();
    tokio::task::spawn_blocking(move || {
        let mut context = Context {
            local,
            record,
            project,
            request,
            rt: tokio::runtime::Handle::current(),
        };
        let result = context.execute(current, choice);
        match result
            .as_ref()
            .ok()
            .and_then(|value| value["kind"].as_str())
        {
            Some("completed") => context.rt.block_on(context.project.report("applied")),
            Some("blocked") | None => context.rt.block_on(context.project.report("blocked")),
            _ => (),
        }
        result
    })
    .await?
}

struct Context {
    local: Checkout,
    record: Record,
    project: Project,
    request: String,
    rt: tokio::runtime::Handle,
}

impl Context {
    fn attempt(&self) -> Result<&Run> {
        self.record.running.as_ref().context("No current run.")
    }

    fn save(&self) -> Result<()> {
        ledger::save(&self.local.state, &self.record)
    }

    fn verify(&self) -> Result<()> {
        Self::verify_checkout(&self.local.root, &self.local.id, &self.attempt()?.branch)
    }

    fn verify_checkout(root: &Path, id: &str, expected: &str) -> Result<()> {
        ensure!(
            Checkout::id(root)? == id && branch(root)? == expected,
            "Checkout changed. Restore the original branch and commit, then resume the same request."
        );
        Ok(())
    }

    fn execute(&mut self, current: Base, mut choice: Option<Value>) -> Result<Value> {
        self.verify()?;
        let (base, mut observe) = if let Some(input) = &self.attempt()?.input {
            (input.clone(), true)
        } else {
            let sync = self.reconcile(current, choice.take())?;
            if sync["state"] != "clean" {
                return Ok(self.blocked("before", &sync, None));
            }
            let input = Base::checked(sync["base"].clone())?;
            self.record.running.as_mut().context("Missing run.")?.input = Some(input.clone());
            // From here on a command may have been submitted. Never sync
            // over concurrent edits before looking up its durable result.
            self.save()?;
            (input, false)
        };
        let end = Instant::now() + Duration::from_secs(300);
        self.project
            .tracker
            .phase(if observe { "recovering" } else { "launch" });
        let mut last = String::new();
        loop {
            if !observe {
                self.verify()?;
            }
            let mut result = self.rt.block_on(
                self.project
                    .call(json!({"kind":"command","base":base,"observe":observe})),
            )?;
            match result["kind"].as_str() {
                Some("discarded") => {
                    return discarded(&self.local, &mut self.record, &self.request);
                }
                Some("absent") if observe && self.attempt()?.id.is_none() => {
                    // The original launch may never have reached Compute.
                    // Only retry its identical pin while both ends match.
                    ensure!(
                        self.rt.block_on(super::head(&self.project))? == base
                            && self.clean(&base)?,
                        "The saved input changed before launch. Use --discard with this request to retire it only if Compute has no job."
                    );
                    observe = false;
                    continue;
                }
                Some("waiting" | "execution") => {
                    if let Some(fields) = result.as_object_mut() {
                        fields.remove("key");
                    }
                    if let Some(page) = result["output"].as_array_mut() {
                        for item in page {
                            let bytes = STANDARD
                                .decode(item["data"].as_str().context("Invalid log page.")?)?;
                            item["text"] = json!(String::from_utf8_lossy(&bytes));
                        }
                    }
                    let waiting = result["kind"] == "waiting";
                    let info = &result["info"];
                    let id = if waiting { &result["id"] } else { &info["id"] }
                        .as_str()
                        .context("Missing command ID.")?;
                    ensure!(
                        self.attempt()?
                            .id
                            .as_deref()
                            .is_none_or(|prior| prior == id)
                            && (waiting
                                || (info["tree"] == self.project.id()
                                    && info["revision"] == base.revision
                                    && info["pty"] == false)),
                        "Wrong command or revision. Keep the checkout."
                    );
                    if self.attempt()?.id.is_none() {
                        self.record.running.as_mut().context("Missing run.")?.id =
                            Some(id.to_owned());
                        self.save()?;
                    }
                    let state = if waiting {
                        "review"
                    } else {
                        info["state"].as_str().context("Missing command state.")?
                    };
                    if state != last
                        && matches!(
                            state,
                            "queued"
                                | "starting"
                                | "running"
                                | "stopping"
                                | "publishing"
                                | "review"
                                | "failed"
                                | "succeeded"
                                | "cancelled"
                                | "unknown"
                                | "conflict"
                        )
                    {
                        self.project.tracker.phase(state);
                        last = state.to_string();
                    }
                    self.project.tracker.computer(&result["copy"]);
                    if waiting || Instant::now() >= end {
                        result["request"] = json!(self.request);
                        result["sync"] = json!("pending");
                        return Ok(result);
                    }
                    match info["state"].as_str() {
                        Some("queued" | "starting" | "running" | "stopping" | "publishing") => {
                            observe = true;
                            continue;
                        }
                        Some("failed" | "succeeded" | "cancelled") => {}
                        _ => return Ok(self.blocked("publication", &Value::Null, Some(&result))),
                    }
                    let Some(published) = info["published"].as_u64() else {
                        return Ok(self.blocked("publication", &Value::Null, Some(&result)));
                    };
                    self.verify()?;
                    self.project.tracker.phase("reconcile");
                    let head = self.rt.block_on(super::head(&self.project))?;
                    ensure!(
                        published >= base.revision && head.revision >= published,
                        "Publication is not yet available."
                    );
                    let sync=self.reconcile(head,choice.take()).with_context(||format!(
                        "Command {id} published revision {published}. Retain both directories and resume --request {} to sync.",self.request))?;
                    if sync["state"] != "clean" {
                        return Ok(self.blocked("after", &sync, Some(&result)));
                    }
                    let applied = Base::checked(sync["base"].clone())?;
                    ensure!(
                        applied.revision >= published,
                        "The replica has not reached the published revision."
                    );
                    let receipt = json!({"kind":"completed","request":self.request,"tree":self.project.id(),"id":id,
                        "input":base,"info":info,"sync":"clean","applied":applied,"output":result["output"],
                        "gap":result["gap"],"next":result["next"]});
                    self.record.running = None;
                    self.record.completed = Some(receipt.clone());
                    self.save()?;
                    return Ok(receipt);
                }
                Some("refused") => return Ok(self.blocked("launch", &Value::Null, Some(&result))),
                _ => bail!("Unrecognized command reply. Resume the same request."),
            }
        }
    }

    fn blocked(&self, phase: &str, report: &Value, result: Option<&Value>) -> Value {
        json!({"kind":"blocked","phase":phase,"request":self.request,"tree":self.project.id(),
        "info":result.map(|r|&r["info"]),"message":result.map(|r|&r["message"]),
        "sync":report["state"],"head":report["head"],"base":report["base"],
        "conflicts":report["conflicts"],"blocked":report["blocked"],
        "next":if phase=="launch" {
            "Resume the same request. To retire it instead, add --discard. Compute will refuse if a job exists."
        } else {
            "Keep both copies. Review the exact versions. For a conflict, resume --request with --resolve ID --take local or remote. Never launch a replacement for an uncertain command."
        }})
    }
}
