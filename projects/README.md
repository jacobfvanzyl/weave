# Local Weave Projects

Start a [Project](../docs/adr/0054-weave-projects.md) with an empty folder
or an existing checkout. The standalone Rust library and `weave-projects`
binary work offline on macOS and Linux. They use no Dispatcher, Agent, Rex,
Host, cloud account or background process. The paired `weave projects`
command still manages the Dispatcher's separate catalogue.

## Try it

From the Weave checkout, build with Rust 1.95. The first build needs access
to the same private PandoFS source as [the Weave embedding](../pandofs/README.md).
With the dependencies cached, add `--offline` to the Cargo commands.

```sh
CARGO_NET_GIT_FETCH_WITH_CLI=true cargo build --locked --manifest-path projects/Cargo.toml
export PATH="$PWD/projects/target/debug:$PATH"

demo=$(mktemp -d)
export WEAVE_PROJECTS_HOME="$demo/state"
mkdir "$demo/draft"
cd "$demo/draft"
weave-projects init --name "Field notes"
echo first > notes
weave-projects checkpoint
echo second > notes
weave-projects checkpoint
weave-projects history
weave-projects read 2 notes
weave-projects inspect
weave-projects list --json
```

The empty folder is version 1. Reading version 2 prints `first` and leaves
`second` in the file. A checkpoint with the same PandoFS root adds no version.
Use `init PATH` for an existing directory. Repeating it reopens the same
Project. Use `inspect` (also `discover`) from any subdirectory or pass
`-C PATH`. The JSON result identifies the containing tree separately from
the Project's selected tree. `list` and `inspect` show saved metadata.
`read` streams verified regular-file bytes, including with `--json`.

## Add Git and work on another branch

Continue in the same shell. Git is required only for Git Projects. Use
a recent Git with `worktree list --porcelain -z` support.

```sh
weave-projects git-init
git add notes
git -c user.name=Example -c user.email=example@example.invalid commit -m "Start notes"
echo unfinished >> notes
echo private-draft > scratch
weave-projects branch topic/outline --create
weave-projects inspect
git status --short
weave-projects branch main
```

* A Standard Project has one tree. `git-init` initializes Git on `main`
  without staging or committing. If you ran `git init` yourself, use
  `git-init` or repeat `init` at the root to adopt it. The Project, Placement,
  default tree and earlier versions survive. Initializing from an existing
  Git worktree registers just that checkout.
* `branch NAME` reopens a registered tree, adopts an existing worktree for
  that local branch, or asks Git to check it out in a fresh `weave-wt-*`
  sibling of the selected tree. `--create` also allows a missing branch to
  start at the selected tree's current commit. Make the first commit yourself.
  No dirty edits are copied to the new branch. No existing checkout is
  switched, reset, stashed, cleaned or removed.
* `select TREE_ID` uses the ID shown by `inspect`. Changing selection saves
  both the outgoing and incoming trees. The selection persists per Project
  and leaves its default alone. Your shell stays in its original directory.
  Change to the printed path to edit the selected tree. `checkpoint`,
  `history` and `read` always operate on the **containing** tree.
* External branch switches, a changed detached HEAD or a replaced checkout
  block capture. Restore the original association before retrying. New
  commits on the same branch update its recorded base on capture. If Git
  completed an operation before a later error, inspect `git worktree list`
  and the reported directory. Retry after correcting the problem. Weave
  leaves those files in place and can adopt a completed checkout.

## Embed the library

Use a Cargo path dependency on `projects/` with `default-features = false`
to omit the CLI. Keep the sibling [file policy](../pandofs/paths.json) in
the build checkout. The operations are synchronous and take a lock on the
private home. A UI can run them on a blocking worker.

```rust
use std::path::Path;
use weave_projects::Projects;

fn open(home: &Path, directory: &Path) -> anyhow::Result<()> {
    let projects = Projects::open(home)?;
    let project = projects.init(directory, None)?;
    let found = projects.discover(directory)?;
    assert_eq!(found.project.catalogue.id, project.catalogue.id);
    projects.checkpoint(directory)?;
    Ok(())
}
```

Use `list`, `git_init`, `branch`, `select` and `read` on the same handle.
Only `Project.catalogue` is portable. Treat full local results, including
CLI JSON, as private. Discovery and selection grant no access.

## Files, privacy and limits

* The default home is `~/.weave-projects`. Override it with
  `WEAVE_PROJECTS_HOME` or `--home`. Use a dedicated owner-only directory
  on a trusted local volume, outside all trees. Keep using the same home.
  Each version-1 JSON record atomically pairs its catalogue with private
  paths, directory identities, selection and per-tree PandoFS root history.
  `objects/` holds immutable PFS1 manifests and content. There is no
  publication step. No marker or database is written into the worktree.
  Back up the entire home and your checkouts. **Saved bytes are unencrypted**
  and remain after deleting a working file. There is no garbage collection.
* Standard directories include ordinary files, independent of ignore files.
  Git trees include tracked working bytes and eligible untracked files
  from `git ls-files --cached --others --exclude-standard`. That inventory
  sees user global ignores, repository excludes and `.gitignore`. It skips
  system Git config. Checkout runs without hooks, global config, submodule
  recursion or network fetches. For custom filters or Git LFS, prepare the
  worktree with Git first. Use trusted repositories.
* Both modes exclude [local-only names and generated directories](../pandofs/paths.json),
  even when tracked. This covers `.git`, `.env`, common credential paths
  and `node_modules`. Other secrets in eligible files will be saved. Unsafe
  links, nested repositories, special files, non-UTF-8 paths, case collisions
  or concurrent edits can prevent a snapshot. Use disjoint roots. There is
  no automatic relocation or branch reassociation.
* This is explicit local versioning. No continuous watcher, remote placement,
  peer sync, hosted publication, multi-machine Git coordination or Agent
  integration is included.

Run `cargo test --manifest-path projects/Cargo.toml --locked` and
`cargo clippy --manifest-path projects/Cargo.toml --locked --all-targets -- -D warnings`.
Tests use disposable roots and exercise the built binary across restarts.
