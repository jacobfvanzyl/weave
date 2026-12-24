use std::env;
use std::io;
use std::path::PathBuf;

use anyhow::Context;
use anyhow::Result;
use clap::Parser;
use clap::Subcommand;
use weave_projects::Project;
use weave_projects::Projects;

/// Manage local Weave Projects and PandoFS snapshots offline.
#[derive(Parser)]
#[command(version)]
struct Cli {
    /// Dedicated private state directory (defaults to ~/.weave-projects).
    #[arg(
        long,
        global = true,
        env = "WEAVE_PROJECTS_HOME",
        hide_env_values = true
    )]
    home: Option<PathBuf>,

    /// Look up the Project from this directory.
    #[arg(short = 'C', long, global = true, default_value = ".")]
    directory: PathBuf,

    /// Print local metadata as JSON (read always writes raw file bytes).
    #[arg(long, global = true)]
    json: bool,

    #[command(subcommand)]
    action: Action,
}

#[derive(Subcommand)]
enum Action {
    /// Register an existing directory and snapshot its eligible files.
    Init {
        /// Defaults to the lookup directory.
        path: Option<PathBuf>,
        /// Defaults to the directory name.
        #[arg(long)]
        name: Option<String>,
    },
    /// List locally registered Projects.
    List,
    /// Show this Project, its local Placement and all Working Trees.
    #[command(visible_alias = "discover")]
    Inspect,
    /// Initialize or adopt Git in a Standard Project without making a commit.
    GitInit,
    /// Select a Working Tree by ID, saving both trees when changing selection.
    Select {
        /// Working Tree ID from inspect or list.
        tree: String,
    },
    /// Open and snapshot a local branch in its own Working Tree.
    Branch {
        /// Local Git branch name.
        name: String,
        /// Start a missing branch from the selected tree's HEAD.
        #[arg(long)]
        create: bool,
    },
    /// Save changed files in the containing tree as a new local version.
    Checkpoint,
    /// List saved versions of the containing tree, oldest first.
    History,
    /// Write a saved file to stdout. Versions start at one, paths at the tree root.
    Read {
        /// Version number from history.
        version: usize,
        /// Relative path of a regular file.
        file: String,
    },
}

fn show(project: &Project, containing: Option<&str>) {
    let c = &project.catalogue;
    println!("{} ({:?})  {}", c.name, c.kind, c.id);
    println!("  Local Placement  {}", c.placement.id);
    for tree in &c.trees {
        let replica = &project.replicas[&tree.id];
        let mut flags = vec![];
        if tree.id == c.default_tree {
            flags.push("default");
        }
        if tree.id == project.selected_tree {
            flags.push("selected");
        }
        if Some(tree.id.as_str()) == containing {
            flags.push("here");
        }
        println!("  {}  {}  {}", tree.name, tree.id, flags.join(", "));
        println!(
            "    {}  v{}",
            replica.directory.path.display(),
            replica.versions.len()
        );
        if let Some(git) = &tree.git {
            println!(
                "    {}  {}",
                git.branch.as_deref().unwrap_or("(detached)"),
                git.base_commit.as_deref().unwrap_or("(no commits)")
            );
        }
    }
}

fn json(value: &impl serde::Serialize) -> Result<()> {
    println!("{}", serde_json::to_string_pretty(value)?);
    Ok(())
}

fn main() -> Result<()> {
    let cli = Cli::parse();
    let home = cli
        .home
        .or_else(|| env::var_os("HOME").map(|h| PathBuf::from(h).join(".weave-projects")))
        .context("set WEAVE_PROJECTS_HOME or --home")?;
    let projects = Projects::open(&home)?;
    let dir = &cli.directory;
    let project = match cli.action {
        Action::Init { path, name } => {
            projects.init(path.as_ref().unwrap_or(dir), name.as_deref())?
        }
        Action::List => {
            let list = projects.list()?;
            if cli.json {
                return json(&list);
            }
            for project in &list {
                show(project, None);
            }
            return Ok(());
        }
        Action::Inspect => {
            let found = projects.discover(dir)?;
            if cli.json {
                return json(&found);
            }
            show(&found.project, Some(&found.containing_tree));
            return Ok(());
        }
        Action::GitInit => projects.git_init(dir)?,
        Action::Select { tree } => projects.select(dir, &tree)?,
        Action::Branch { name, create } => projects.branch(dir, &name, create)?,
        Action::Checkpoint => projects.checkpoint(dir)?,
        Action::History => {
            let found = projects.discover(dir)?;
            let versions = &found.project.replicas[&found.containing_tree].versions;
            if cli.json {
                return json(versions);
            }
            for (i, root) in versions.iter().enumerate() {
                println!("{}  {root}", i + 1);
            }
            return Ok(());
        }
        Action::Read { version, file } => {
            return projects.read(dir, version, &file, &mut io::stdout().lock());
        }
    };
    if cli.json {
        return json(&project);
    }
    show(&project, None);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::Cli;
    use clap::CommandFactory;

    #[test]
    fn help() {
        let mut cli = Cli::command()
            .name("weave-projects")
            .bin_name("weave-projects");
        cli.build();
        let mut help = cli.render_help().to_string();
        for command in cli.get_subcommands_mut().filter(|c| c.get_name() != "help") {
            help.push('\n');
            help.push_str(&command.render_help().to_string());
        }
        insta::assert_snapshot!(help);
    }
}
