# Preparing an Environment (WVE-321)

[ADR 0048](../../docs/adr/0048-computers-and-execution.md) separates the
software a task needs from where it runs. A Weave service resolves an
Environment before asking for command approval. The agent still uses
`weave_shell`. Resolution, review and ordinary Working Tree file operations
need no Computer.

## Review and bind

Pass three independent inputs to the [resolver](../../durable/compute/environment.ts).
The owner supplies personal defaults and a reusable Environment. An optional
Project can add tool requirements and one setup script. Use the trusted
catalog's Project and Working Tree IDs. Only accept the Project's contribution
in the Project slot. Never spread a checkout's settings into personal defaults,
trust, placement or credentials.

Each layer has an ID, a version, optional `tools` and optional inline Bash
`setup`. Supply the exact script text for review. Weave never discovers hooks
by walking the checkout. The combined scripts may use up to 32 KiB in UTF-8.

```ts
const input = {
  tree,
  personal: { id: "defaults", version: "4", setup: "mkdir -p .config" },
  environment: {
    id: "build",
    version: "2",
    tools: [{ name: "git", sha256: approvedGitDigest }],
  },
  project: { id: project, version: "8", setup: "mkdir -p .cache/compiler" },
};
const review = reviewEnvironment(input);
```

Show the owner `review.project.setup`, the Project, the tree and
`review.environment.version`. A Project script requires an independent,
explicit trust record containing `{ project, tree, version }` for that
resolved version. The person granting trust must be able to review the exact
bytes. Never synthesize a grant from the review or from a command approval.
An absent or stale record blocks resolution. Pure tool checks need no script
grant. This is a private service API. There is no trust prompt in the app or CLI yet.

```ts
const plan = resolveEnvironment(input, ownerTrustRecord);
const placement = { tree, computer, profile, environment: plan.environment };
const provider = new HostProvider({ plan, placement, db, connector, replica });
const compute = shellService(provider, policy);
```

The same `plan` and `placement` work with the Docker and Sprites constructors
when the Computer meets the requirements. `policy` supplies the existing
`resolve`, `describe` and `authorized` checks for that Computer and grant.
It remains responsible for access and revocation. The [shell service](../../durable/compute/commands.ts)
pins the logical Computer, profile and Environment to the original target,
shows the version in the approval summary and checks that binding on dispatch
and recovery. A Session move cannot redirect an approval. Reopen the original
provider to reconcile unfinished work.

The version hashes the schema version, tree, normalized layers in order,
exact script bytes and sorted executable pins. A change in any of these
requires a new version, including a changed script under an unchanged label.
Computer, profile, credentials and current file revision are separate.
The operation still pins the exact revision. The only Environment data in the
Thread target is the ID and version. A copied review or serialized plan cannot
authorize setup. Reconstruct the plan from the original inputs and owner trust
when reopening a provider.

## Installation and verification

| Event | What the provider does |
| --- | --- |
| First preparation | Verify machine ownership, save a private directory name in the Computer database, then claim the directory exclusively. Check native pins before any script. Run personal, reusable and Project setup in order. Verify every pin and write the version marker last. |
| Reopen, restart or wake | Use the same database and machine. Check the existing marker, directories and executable hashes. A missing marker, wrong hash or shadowed tool blocks launch. No script runs. |
| Attach another viewer | Reuse the attachment or running process. Attaching has no setup hook. |
| Start a new process | Recheck the installation and approved revision before dispatch. The Host holds the directory open and rechecks its identity before launch. Each check authorizes one launch on the same connection. A new Sprite exec gets the private home and tool path. |
| Lost setup response | Verify the recorded installation. Never resend a setup script to that machine. If proof is missing, keep execution blocked. |
| Disposal | Keep permanent Host state. Delete a managed Computer only on the last release and after verifying ownership. Clear the machine, Host and installation receipts together. A newly provisioned Computer gets its own installation. |

[Bootstrap](../../durable/compute/bootstrap.ts) runs in a fresh private home
outside the Working Tree, with an empty inherited environment, a controlled
`PATH` and a private cache. Scripts arrive on stdin and run in separate
noninteractive Bash processes. Share files between steps. Environment
variable exports last only for the current script. Keep scripts synchronous and
self-contained. The preparation timeout is two minutes. Weave discards
script output. A failure is reported as
`Environment preparation failed`.

Use at most 64 distinct tool names. A pin is a simple executable name and a
lowercase SHA-256 digest of its file contents. Conflicting pins fail before
provisioning. A native pin must resolve on the machine's system path before
setup and remain unshadowed. An `installed: true` pin must be supplied by
setup as an executable regular file in `$HOME/bin`. The verifier hashes
the file without running it. Verification covers declared executables.
Libraries, network inputs and other effects of arbitrary scripts require
their own reproducibility controls.

The [Host](../../host/src/compute/mod.rs) uses a private subdirectory of its
state directory. It removes a failed new installation only if the directory
still has the original device and inode. It preserves existing installations
and replacements. A failed check leaves the receipt intact. After a failed
creation, deliberately provision a fresh binding with a new private database
for a new attempt. Preserve the old database and any outstanding work. A
[Sprite](../../durable/compute/sprites/prepare.ts) uses a private directory
under `/var/tmp`. The [reusable Sprite](README.md#flyio-sprites-wve-319)
checks the original installation if its setup reply is lost. Keep the Host
state and database outside any synchronized tree.

Scripts have the authority of the execution account. Clearing inherited
variables and moving the home directory do not sandbox a permanent Mac or
Linux account. A script can still read other paths or fetch mutable content
where that account permits it. Never put secrets in scripts or base recipes.
Use isolated compute for work that should not have that access.

## Provisioning choices

The [Dev Container lifecycle](https://github.com/devcontainers/spec/blob/main/docs/specs/devcontainerjson-reference.md#lifecycle-scripts)
separates creation, startup and client attachment. Weave follows that split
and makes successful preparation a prerequisite for a writing process.

| Approach | Decision |
| --- | --- |
| Machine-native tools and setup | Use now. The same private bootstrap works with Bash and either system SHA-256 utility on a Mac, a network-disabled Docker image or a Sprite. Pin the actual executable for the selected platform. |
| [Devbox](https://www.jetify.com/docs/devbox/configuration) | Its Nix packages are useful for building tools. Shell and run entry points can evaluate init hooks and load environment files. Avoid invoking them on attach, restart or every command. |
| [Nix](https://nix.dev/manual/nix/2.36/command-ref/new-cli/nix3-develop.html) | A future builder could realize pinned closures with restricted inputs and lock updates disabled. It would need a trusted store, platform-specific outputs and a policy for executable hooks. The current provider requires no Nix installation. |

### Prepared Sprite bases

Use `plan.base` as a recipe for a future clean builder. It contains only
the reusable layer's native tool pins and their own version. Personal inputs,
setup scripts, Project requirements, Working Tree contents, credential
material and arbitrary checkpoint IDs have no slot in the recipe.

[Fly's fork operation](https://fly.io/changelog/sprites-2-0-is-generally-available/)
copies a checkpoint's disk and settings. Build any future checkpoint in a
dedicated clean Sprite before attaching a Working Tree, running user setup
or granting credentials. Verify the fork's identity, settings and native pins
independently. Never promote a used Computer to a base. WVE-321 produces
the recipe and verifies native tools on the destination. It does not create,
fork or publish a live checkpoint.
