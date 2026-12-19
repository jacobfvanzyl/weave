//! Only an exact match or an empty selection can establish a common base.
//! Keep all selectors on the Mac. Neither manifests nor signed requests
//! include an absolute path or a local-only name.
use std::path::Path;
use std::path::PathBuf;

use anyhow::Context as _;
use anyhow::Result;
use anyhow::ensure;
use serde::Deserialize;
use serde::Serialize;
use serde_json::Value;
use serde_json::json;

use super::super::Project;
use super::super::folder;
use super::super::folder::Base;
use super::super::folder::scan;
use super::super::hash;
use super::super::ledger;
use super::registry;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Review {
    pub scope: String,
    pub root: PathBuf,
    pub state: PathBuf,
    pub base: Base,
    head: Base,
    pub git: bool,
    pub filter: scan::Rules,
    pub mode: String,
    pub automatic: bool,
    pub identity: (u64, u64),
    include: bool,
    source: String,
}

impl Review {
    fn id(&self) -> Result<String> {
        Ok(hash(serde_json::to_vec(self)?))
    }

    pub fn read(project: &Project, id: &str) -> Result<Self> {
        ensure!(
            ledger::valid(id),
            "Use an approval from this Project's sync preview."
        );
        let review: Self = ledger::read(&registry::dir()?.join(format!("{id}.review")))
            .context("Preview the folder on this Mac first.")?;
        ensure!(
            review.scope == project.binding() && review.id()? == id,
            "Approval belongs to another device or Project."
        );
        Ok(review)
    }

    pub fn verify(&self) -> Result<()> {
        ensure!(
            scan::canonical(&self.root)? == self.root,
            "The folder path changed."
        );
        let current = scan::scan(&self.root, self.include)?;
        ensure!(
            self.identity == current.identity && folder::digest(&current)? == self.source,
            "The folder changed. Review it again before attaching."
        );
        let mut rules = scan::rules()?;
        rules.paths = self.filter.paths.clone();
        ensure!(
            rules == self.filter,
            "File exclusions changed. Review the folder again."
        );
        ensure!(
            self.state
                .symlink_metadata()
                .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound),
            "The private state path is in use. Review the folder again."
        );
        Ok(())
    }
    pub fn observed(&self) -> &Base {
        &self.head
    }
}

pub(super) fn protect(root: &Path) -> Result<()> {
    let path = root.to_str().context("Select a UTF-8 folder.")?;
    ensure!(
        !path.chars().any(char::is_control),
        "Choose a folder with a printable path."
    );
    // A cloud Project must not encompass Weave's executables or launch jobs.
    if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
        let home = home.canonicalize().unwrap_or(home);
        for name in [
            ".local/bin",
            "Library/LaunchAgents",
            "Applications/Weave.app",
        ] {
            let reserved = home.join(name);
            ensure!(
                !reserved.starts_with(root) && !root.starts_with(&reserved),
                "Choose a Project folder outside Weave's programs and launch jobs."
            );
        }
    }
    Ok(())
}

pub async fn preview(
    project: &Project,
    path: &Path,
    include: bool,
    automatic: bool,
) -> Result<Value> {
    project.still_paired()?;
    let root = scan::canonical(path)?;
    protect(&root)?;
    super::schedule::available(automatic)?;
    registry::admit(project, &root)?;
    let head = folder::head(project).await?;
    let (source, mut remote) = tokio::try_join!(
        folder::capture(&root, include),
        folder::manifest(project, &head)
    )?;
    let digest = folder::digest(&source)?;
    let matches = |files: &std::collections::BTreeMap<String, folder::Entry>| {
        source.files.len() == files.len()
            && source
                .files
                .iter()
                .zip(files.values())
                .all(|(f, r)| &f.entry == r)
    };
    let hydrate = source.files.is_empty() && source.missing.is_empty() && !remote.is_empty();
    let mut base = head.clone();
    if !hydrate && !matches(&remote) {
        if let Some(earlier) = folder::last_import(project, &root, include, &digest)?
            && earlier.revision < head.revision
        {
            remote = folder::manifest(project, &earlier).await?;
            base = earlier;
        }
        ensure!(
            matches(&remote),
            "This folder differs from the Project. Match the import's untracked setting, import the folder first, or choose a new empty folder."
        );
    }
    let mut filter = scan::rules()?;
    filter.paths.extend(source.ignored.iter().cloned());
    if !include {
        filter.paths.extend(source.untracked.iter().cloned());
    }
    for key in remote.keys() {
        for p in Path::new(key).ancestors().filter_map(Path::to_str) {
            ensure!(
                !filter.paths.contains(p),
                "A private file or folder overlaps the Project at {p:?}."
            );
        }
    }
    if source.git {
        super::guard::check_git(&root, remote.keys().map(String::as_str))?;
    }
    ensure!(
        folder::head(project).await? == head,
        "This Project changed. Preview sync again."
    );
    project.still_paired()?;
    let mut random = [0; 16];
    getrandom::fill(&mut random)
        .map_err(|_| anyhow::anyhow!("Cannot reserve a private state name."))?;
    let state = root.with_file_name(format!(".weave-sync-{}", &hash(random)[..32]));
    let review = Review {
        scope: project.binding().to_owned(),
        root,
        state,
        base,
        head,
        git: source.git,
        filter,
        mode: if hydrate { "hydrate" } else { "match" }.to_owned(),
        include,
        automatic,
        source: digest,
        identity: source.identity,
    };
    let id = review.id()?;
    ledger::save(&registry::dir()?.join(format!("{id}.review")), &review)?;
    Ok(
        json!({"kind":"preview","approval":id,"project":project.id(),"folder":review.root,
        "mode":review.mode,"git":review.git,"base":review.base,"head":review.head,"automatic":automatic,
        "includeUntracked":include,"untracked":source.untracked.len(),"files":remote.len(),
        "bytes":remote.values().map(|v|v.size).sum::<u64>(),"excluded":review.filter.paths.len(),
        "examples":review.filter.paths.iter().take(20).collect::<Vec<_>>(),
        "notice":"Regular files, new files, executable bits and deletions sync both ways. Current omissions stay local. Git ignores in a checkout, known private paths and generated directories stay on this Mac. Only attach a trusted folder. Keep its private state sibling."}),
    )
}
