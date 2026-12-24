//! Local Weave Projects. Callers supply a private home and ordinary paths.
//! Only the Catalogue is portable. Membership confers no access rights.
mod git;
mod snapshots;

use std::collections::BTreeMap;
use std::collections::HashSet;
use std::fs;
use std::fs::File;
use std::io::Write;
use std::os::unix::fs::DirBuilderExt;
use std::os::unix::fs::MetadataExt;
use std::path::Path;
use std::path::PathBuf;

use anyhow::Context;
use anyhow::Result;
use anyhow::ensure;
use pandofs::format::DirectoryId;
use serde::Deserialize;
use serde::Serialize;
use tempfile::NamedTempFile;

#[derive(Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Standard,
    Git,
}

#[derive(Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Git {
    pub branch: Option<String>,
    pub base_commit: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct WorkingTree {
    pub id: String,
    pub name: String,
    pub git: Option<Git>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Placement {
    pub id: String,
    pub location: String,
    pub trees: Vec<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Catalogue {
    pub id: String,
    pub name: String,
    pub kind: Kind,
    pub default_tree: String,
    pub trees: Vec<WorkingTree>,
    pub placement: Placement,
}

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Directory {
    pub path: PathBuf,
    device: u64,
    inode: u64,
}

impl Directory {
    fn open(path: &Path) -> Result<Self> {
        let path = path
            .canonicalize()
            .with_context(|| format!("open {}", path.display()))?;
        let meta = path.metadata()?;
        ensure!(meta.is_dir(), "expected a directory at {}", path.display());
        ensure!(path.to_str().is_some(), "non-UTF-8 directory");
        Ok(Self {
            path,
            device: meta.dev(),
            inode: meta.ino(),
        })
    }

    fn verify(&self) -> Result<()> {
        ensure!(
            &Self::open(&self.path)? == self,
            "directory replaced at {}",
            self.path.display()
        );
        Ok(())
    }
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Replica {
    pub directory: Directory,
    /// Oldest first. The one-based position identifies a local version,
    /// including a later return to an earlier root.
    pub versions: Vec<DirectoryId>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Project {
    format: u32,
    pub catalogue: Catalogue,
    pub selected_tree: String,
    pub replicas: BTreeMap<String, Replica>,
    repository: Option<Directory>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Discovery {
    pub project: Project,
    /// The caller's actual directory may differ from the selected tree.
    pub containing_tree: String,
}

fn id(prefix: &str) -> Result<String> {
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes).map_err(|e| anyhow::anyhow!("generate ID: {e}"))?;
    Ok(format!("{prefix}-{:032x}", u128::from_be_bytes(bytes)))
}

fn disjoint(a: &Path, b: &Path) -> Result<()> {
    ensure!(
        !a.starts_with(b) && !b.starts_with(a),
        "overlapping directories {} and {}",
        a.display(),
        b.display()
    );
    Ok(())
}

impl Project {
    fn validate(&self) -> Result<()> {
        let c = &self.catalogue;
        let ids: HashSet<_> = c.trees.iter().map(|t| &t.id).collect();
        let git = c.kind == Kind::Git;
        let mut branches = HashSet::new();
        ensure!(
            self.format == 1
                && c.placement.location == "local"
                && ids.len() == c.trees.len()
                && ids.len() == self.replicas.len()
                && ids.contains(&c.default_tree)
                && ids.contains(&self.selected_tree)
                && ids.len() == c.placement.trees.len()
                && ids == c.placement.trees.iter().collect()
                && (git || ids.len() == 1)
                && git == self.repository.is_some(),
            "invalid local Project catalogue"
        );
        for tree in &c.trees {
            let replica = self
                .replicas
                .get(&tree.id)
                .context("missing local replica")?;
            ensure!(
                !replica.versions.is_empty()
                    && replica.directory.path.is_absolute()
                    && tree.git.is_some() == git,
                "invalid Working Tree"
            );
            if let Some(branch) = tree.git.as_ref().and_then(|g| g.branch.as_ref()) {
                ensure!(branches.insert(branch), "duplicate Git branch");
            }
        }
        Ok(())
    }

    fn register(&mut self, directory: Directory, git: Option<Git>) -> Result<String> {
        let id = id("tree")?;
        let name = git
            .as_ref()
            .and_then(|g| g.branch.clone())
            .unwrap_or_else(|| self.catalogue.name.clone());
        self.catalogue.trees.push(WorkingTree {
            id: id.clone(),
            name,
            git,
        });
        self.catalogue.placement.trees.push(id.clone());
        self.replicas.insert(
            id.clone(),
            Replica {
                directory,
                versions: vec![],
            },
        );
        Ok(id)
    }

    fn check(&self, tree: &WorkingTree) -> Result<Option<(Directory, Git)>> {
        let dir = &self.replicas[&tree.id].directory;
        dir.verify()?;
        let current = git::checkout(&dir.path)?;
        ensure!(
            current.as_ref().map(|v| &v.0) == self.repository.as_ref(),
            "repository changed at {}, use git-init to adopt Git on a Standard Project",
            dir.path.display()
        );
        if let (Some((_, now)), Some(saved)) = (&current, &tree.git) {
            ensure!(
                now.branch == saved.branch
                    && (now.branch.is_some() || now.base_commit == saved.base_commit),
                "branch changed outside Weave at {}, restore the original checkout",
                dir.path.display()
            );
        }
        Ok(current)
    }

    fn capture(&mut self, home: &Path, id: &str) -> Result<()> {
        let tree = self
            .catalogue
            .trees
            .iter()
            .find(|t| t.id == id)
            .context("unknown Working Tree")?;
        let before = self.check(tree)?;
        let dir = &self.replicas[id].directory;
        disjoint(home, &dir.path)?;
        let root = snapshots::capture(home, &dir.path, before.is_some())?;
        dir.verify()?;
        ensure!(
            before == git::checkout(&dir.path)?,
            "checkout changed during capture"
        );
        let versions = &mut self
            .replicas
            .get_mut(id)
            .context("missing replica")?
            .versions;
        if versions.last() != Some(&root) {
            versions.push(root);
        }
        let tree = self
            .catalogue
            .trees
            .iter_mut()
            .find(|t| t.id == id)
            .context("unknown tree")?;
        tree.git = before.map(|v| v.1);
        Ok(())
    }
}

/// Each operation takes a short-lived interprocess lock. No service or
/// process-global current Project is needed.
pub struct Projects {
    home: Directory,
}

impl Projects {
    pub fn open(home: &Path) -> Result<Self> {
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(home)?;
        let meta = home.symlink_metadata()?;
        ensure!(
            meta.is_dir()
                && meta.uid() == rustix::process::geteuid().as_raw()
                && meta.mode() & 0o077 == 0,
            "expected a private, owner-only Projects home"
        );
        Ok(Self {
            home: Directory::open(home)?,
        })
    }

    fn lock(&self) -> Result<File> {
        self.home.verify()?;
        let dir = File::open(&self.home.path)?;
        ensure!(
            dir.metadata()?.mode() & 0o077 == 0,
            "Projects home is no longer private"
        );
        dir.lock()?;
        Ok(dir)
    }

    fn load(&self) -> Result<Vec<Project>> {
        let mut projects = vec![];
        for entry in fs::read_dir(&self.home.path)? {
            let entry = entry?;
            if !entry
                .file_name()
                .as_encoded_bytes()
                .starts_with(b"project-")
            {
                continue;
            }
            ensure!(entry.file_type()?.is_file(), "invalid Project record");
            let p: Project = serde_json::from_reader(File::open(entry.path())?)
                .with_context(|| format!("read {}", entry.path().display()))?;
            p.validate()?;
            ensure!(
                entry.file_name() == std::ffi::OsStr::new(&format!("{}.json", p.catalogue.id)),
                "Project identity mismatch"
            );
            projects.push(p);
        }
        projects.sort_by(|a, b| {
            a.catalogue
                .name
                .cmp(&b.catalogue.name)
                .then(a.catalogue.id.cmp(&b.catalogue.id))
        });
        Ok(projects)
    }

    fn save(&self, project: Project) -> Result<Project> {
        project.validate()?;
        let mut tmp = NamedTempFile::new_in(&self.home.path)?;
        serde_json::to_writer_pretty(&mut tmp, &project)?;
        tmp.as_file().sync_all()?;
        tmp.persist(
            self.home
                .path
                .join(format!("{}.json", project.catalogue.id)),
        )?;
        File::open(&self.home.path)?.sync_all()?;
        Ok(project)
    }

    /// Return saved metadata even when a worktree is currently unavailable.
    pub fn list(&self) -> Result<Vec<Project>> {
        let _lock = self.lock()?;
        self.load()
    }

    fn find(&self, path: &Path) -> Result<Discovery> {
        let path = path.canonicalize()?;
        for project in self.load()? {
            for (id, replica) in &project.replicas {
                if path.starts_with(&replica.directory.path) {
                    replica.directory.verify()?;
                    let containing_tree = id.clone();
                    return Ok(Discovery {
                        project,
                        containing_tree,
                    });
                }
            }
        }
        anyhow::bail!("no local Project at {}", path.display())
    }

    pub fn discover(&self, path: &Path) -> Result<Discovery> {
        let _lock = self.lock()?;
        self.find(path)
    }

    fn available(&self, dir: &Directory) -> Result<()> {
        disjoint(&self.home.path, &dir.path)?;
        for p in self.load()? {
            for replica in p.replicas.values() {
                disjoint(&replica.directory.path, &dir.path)?;
                ensure!(
                    (replica.directory.device, replica.directory.inode) != (dir.device, dir.inode),
                    "registered tree has moved from {}",
                    replica.directory.path.display()
                );
            }
        }
        Ok(())
    }

    /// Adopt an existing directory, including an empty or dirty checkout.
    /// Reopening a registered root never resets the selection or identity.
    pub fn init(&self, path: &Path, name: Option<&str>) -> Result<Project> {
        let _lock = self.lock()?;
        let dir = Directory::open(path)?;
        let checkout = git::checkout(&dir.path)?;
        for project in self.load()? {
            if project
                .replicas
                .values()
                .any(|r| r.directory.path == dir.path)
            {
                ensure!(
                    name.is_none_or(|n| n == project.catalogue.name),
                    "Project already has a different name"
                );
                if project.repository.is_none() && checkout.is_some() {
                    return self.adopt(project);
                }
                for tree in &project.catalogue.trees {
                    project.check(tree)?;
                }
                return Ok(project);
            }
            if let Some((repo, _)) = &checkout {
                ensure!(
                    Some(repo) != project.repository.as_ref(),
                    "repository already registered, select its branch"
                );
            }
        }
        self.available(&dir)?;
        let name = name
            .or_else(|| dir.path.file_name()?.to_str())
            .context("supply a Project name")?;
        ensure!(
            !name.trim().is_empty() && !name.contains(char::is_control),
            "invalid Project name"
        );
        let (repository, git) = checkout.unzip();
        let mut project = Project {
            format: 1,
            catalogue: Catalogue {
                id: id("project")?,
                name: name.to_owned(),
                kind: if git.is_some() {
                    Kind::Git
                } else {
                    Kind::Standard
                },
                default_tree: String::new(),
                trees: vec![],
                placement: Placement {
                    id: id("placement")?,
                    location: "local".into(),
                    trees: vec![],
                },
            },
            selected_tree: String::new(),
            replicas: BTreeMap::new(),
            repository,
        };
        let tree = project.register(dir, git)?;
        project.catalogue.default_tree = tree.clone();
        project.selected_tree = tree.clone();
        project.capture(&self.home.path, &tree)?;
        self.save(project)
    }

    fn adopt(&self, mut project: Project) -> Result<Project> {
        let id = project.catalogue.default_tree.clone();
        let dir = &project.replicas[&id].directory;
        dir.verify()?;
        if git::checkout(&dir.path)?.is_none() {
            git::init(&dir.path)?;
        }
        let (repo, git) = git::checkout(&dir.path)?.context("missing Git checkout")?;
        ensure!(
            !self
                .load()?
                .iter()
                .any(|p| p.repository.as_ref() == Some(&repo)),
            "repository already registered"
        );
        project.repository = Some(repo);
        project.catalogue.kind = Kind::Git;
        project.catalogue.trees[0].git = Some(git);
        project.capture(&self.home.path, &id)?;
        self.save(project)
    }

    /// Initialize Git without staging or committing, or adopt an external git init.
    pub fn git_init(&self, path: &Path) -> Result<Project> {
        let _lock = self.lock()?;
        let project = self.find(path)?.project;
        ensure!(project.repository.is_none(), "already a Git Project");
        self.adopt(project)
    }

    /// Version the containing tree, even if another tree is selected.
    pub fn checkpoint(&self, path: &Path) -> Result<Project> {
        let _lock = self.lock()?;
        let Discovery {
            mut project,
            containing_tree,
        } = self.find(path)?;
        project.capture(&self.home.path, &containing_tree)?;
        self.save(project)
    }

    pub fn select(&self, path: &Path, tree: &str) -> Result<Project> {
        let _lock = self.lock()?;
        let project = self.find(path)?.project;
        self.switch(project, tree.to_owned())
    }

    fn switch(&self, mut project: Project, tree: String) -> Result<Project> {
        ensure!(project.replicas.contains_key(&tree), "unknown Working Tree");
        let previous = project.selected_tree.clone();
        if previous != tree {
            project.capture(&self.home.path, &previous)?;
        }
        project.capture(&self.home.path, &tree)?;
        project.selected_tree = tree;
        self.save(project)
    }

    /// Open a local branch. Only create a missing branch on explicit request,
    /// starting at the selected tree's current commit.
    pub fn branch(&self, path: &Path, name: &str, create: bool) -> Result<Project> {
        let _lock = self.lock()?;
        let mut project = self.find(path)?.project;
        let repo = project
            .repository
            .as_ref()
            .context("Standard Project, run git-init first")?;
        let selected = &project.selected_tree;
        if let Some(tree) = project
            .catalogue
            .trees
            .iter()
            .find(|t| t.git.as_ref().and_then(|g| g.branch.as_deref()) == Some(name))
        {
            let id = tree.id.clone();
            return self.switch(project, id);
        }
        // Refuse a stale registration before letting Git create any new refs.
        for tree in &project.catalogue.trees {
            project.check(tree)?;
        }
        let root = git::open_branch(&project.replicas[selected].directory.path, name, create)?;
        let dir = Directory::open(&root)?;
        self.available(&dir)?;
        let (common, git) = git::checkout(&dir.path)?.context("not a Git checkout")?;
        ensure!(
            &common == repo && git.branch.as_deref() == Some(name),
            "unexpected worktree at {}",
            dir.path.display()
        );
        let id = project.register(dir, Some(git))?;
        self.switch(project, id)
            .with_context(|| format!("register worktree at {}", root.display()))
    }

    /// Stream a verified regular file from a one-based historical version.
    pub fn read(&self, path: &Path, version: usize, file: &str, out: &mut dyn Write) -> Result<()> {
        let found = self.discover(path)?;
        let versions = &found.project.replicas[&found.containing_tree].versions;
        let root = versions
            .get(version.checked_sub(1).context("versions start at 1")?)
            .context("unknown version")?;
        pandofs::read_file(
            &snapshots::Objects(&self.home.path.join("objects")),
            *root,
            file,
            out,
        )
    }
}
