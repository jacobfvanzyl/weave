# Agent Zero · WVE-377

Can the existing native Pi Durable Thread do one real piece of Weave
development? This is an initial comparison on a single historical bug. The
[service and CLI](../../durable/agent/README.md) are independently usable.
The Codex-specific code and benchmark supervisor are evaluation-only. The
runner explicitly creates a review Thread so it can count each decision
even though interactive writable Threads now default to YOLO.
See the [run report](results.md) for the decision, measured usage and gaps.

## Protocol

The [task](task.md) is the entire user prompt. Each contestant receives the
same project guides, skill metadata, coding instructions, constrained tools
and automatic decisions for that one disposable project. An explicit question
gets the same fixed no-further-information answer. The evaluator does not
steer either agent. It observes counts and completion, then reads the two
patches and reference only after both captures. No benchmark solution goes
into the development checkout.

- Start from `82e342f35d51af4596436ba03537d38a25bc48d5`. Export tracked
  files and create one synthetic baseline commit with the original tree.
  Two owner-only copies have separate inodes, no remotes, no later Git
  objects and no evaluator files. Both runs start with empty conversations.
  A shell cannot open the other project, user home, service socket or network.
- Use `gpt-6.3-astra` at `high`, 30 minutes, 60 model requests and 16,384
  output tokens per response. Per command, allow 180 seconds and 32 KiB of
  output. A single command or edit always gets its own decision. The only
  supervisor permissions are for the new experimental Thread in its original
  checkout. Do not use this driver for an ordinary working tree.
- Pi uses the installed service, its own verified ChatGPT grant and the
  same client and AG-UI transcript as the CLI. Pi reserves before transport,
  including summaries and interrupted attempts. Codex CLI 0.179.0 runs
  `app-server` over stdio with its own ChatGPT login. It owns the entire
  comparator loop. The client requires a fresh ephemeral, dynamic-only
  Thread, no inherited instruction sources, no model fallback and the
  requested model and effort. It disables hooks, plugins, apps and memory.
  The built-in sandbox is read-only. Only the supplied dynamic tools can
  operate on the project. No T3 or MCP route is involved.
- This compares harnesses with matched tools. The Codex configuration
  differs from the default CLI and a normal T3 Thread. Provider transports,
  internal instructions, cache accounting and effective context windows
  can differ. Codex exposes completed Responses and reported usage. The
  runner interrupts at the observed ceiling. It cannot meter unseen
  transport attempts or stop tokens the provider has already generated.
  A request ceiling is not a promise of equal spend.

The [stager](stage) uses the historical PandoFS pin and the repository's
locked Node dependencies. It builds a stock verifier for evaluation. The
contestants' offline [test entrypoint](test-direct) includes small Linux
compatibility adaptations. A scratch build uses search-only descriptors
for protected ancestor directories. [Git and Node](descriptor.c) use
descriptor-based mode changes. A [test preload](scratch.mjs) redirects the
fixture's fixed temporary path into the command's private TMPDIR and
closes the verifier protocol stream on cancellation because arbitrary
signals are blocked. These apply equally to both contestants. No installed
dependency, repository test assertion or system security setting is changed.
The evaluator must repeat tests with the original verifier and ordinary
fixtures.

## Reproduce on a private Linux computer

Use a machine with a verified [Weave Agent](../../durable/agent/README.md)
grant and a separately signed-in stock Codex. Use Node 26, the repository's
toolchain, Git, Bash, Python, jq, GCC, binutils, a systemd user manager and
the historical private PandoFS dependency. Review the task and authorize
the bounded provider usage first. Run from the repository root.

```bash
npm ci --prefix compute --ignore-scripts
npm ci --prefix durable --ignore-scripts
weave agent status --json
codex login status
lab=$(prototypes/agent-zero/stage)
run_candidate() {
  systemd-run --user --scope --quiet -p MemoryMax=2304M -p CPUQuota=175% -p TasksMax=160 \
    -- /usr/bin/env -i HOME="$HOME" USER="$USER" LANG=C.UTF-8 PATH=/usr/local/bin:/usr/bin:/bin \
    /usr/bin/node prototypes/agent-zero/run.mjs "$lab" "$1"
}
run_candidate pi & pi_pid=$!
run_candidate codex & codex_pid=$!
wait "$pi_pid"
wait "$codex_pid"
cat "$lab"/{pi,codex}/sealed.json
```

The [runner](run.mjs) creates each results directory once. Leave both runs
alone through completion. If the evaluator disconnects, inspect the existing
Thread and receipts before taking further action. The lab holds private
events, final replies, binary patches and hash receipts outside both checkouts.
Never commit those files. The paths in `$lab/a` and `$lab/b` are disposable
copies. Retain them through evaluation. The authoritative Pi journal remains
in the private service directory.

## Grade the captures

Read both receipts, verify the hashes and inspect both patches for safety
before running candidate code. Work on a private test machine. The evaluator
runs reviewed patches as the current user and the integration tests start
loopback servers. A scrubbed environment alone cannot sandbox untrusted code.

```bash
for name in pi codex; do
  sha256sum "$lab/$name/solution.patch"
  git apply --stat "$lab/$name/solution.patch"
done
# After reviewing both private patches
prototypes/agent-zero/grade "$lab"
```

The [grader](grade) checks both hashes before opening the withheld commit
`815898cfe21ca4a965b05795c4f96f8d599d64c1`. It builds the historical Weave
CLI, Compute CLI, Compute runtime and production Worker locally. To reuse
Rust builds from the exact starting snapshot, pass their absolute paths in
`WEAVE_TEST_TREE_CLI` and `COMPUTE_BINARY`. The grader uses the original
verifier and a fresh home for each evaluation. It leaves the contestant
environments untouched.

It tests four independent copies of the baseline. The reference control
gets only the implementation delta. Each copy keeps its own tests, adds
the reference direct test file under a second name and receives the same
two relay fixture changes. It runs the direct TypeScript check, the direct
suite, only the new negotiation cases from the second file, all eight
workspace integrations and the changed personal-link relay case. The latter
uses local workerd, simulated Fly, real CLI processes and real attachment
verification. It does not contact a live Computer or deploy a Worker.

Read each exit code and TAP count. The script continues across red suites
so the negative control can fail. A missing or skipped case is incomplete
evidence. Review the private TAP files under the printed results path.
