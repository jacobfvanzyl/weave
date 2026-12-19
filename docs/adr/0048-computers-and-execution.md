---
status: accepted
date: 2026-12-16
---

# Lease Computers independently of Threads and Working Trees

A Thread can edit files while every Computer is idle. A person can also
return to a shell long after the Thread that opened it has finished.
Giving either the Thread or the shell ownership of the files makes both
cases fragile. Weave therefore gives each resource its own identity and
lifetime (WVE-294, building on ADRs 0022, 0039 and 0047).

Use **Computer** for the machine, **Host** for the Weave service on it
and **Agent** for the AI assistant. A Host advertises the resources it can
serve. A provider can also expose a Computer directly through its own API.
Running a command never transfers Thread authority to that Computer.

[ADR 0050](0050-named-computers.md) updates placement and the public
command model for Compute v1.

## Decisions

- A Session can bring these resources together. A Thread can also use
  explicitly granted resources without a home. File operations go directly
  to Working Tree storage. PandoFS owns revisions and replica reconciliation.
- Reuse a compatible Computer for a Working Tree and Environment by default.
  A Compute Profile describes capabilities, resource limits and trust.
  Offer explicit selection and retention. Keep incompatible work isolated,
  including its writable replicas. A shared OS account cannot enforce
  different permissions by setting different environment variables.
- Compose personal defaults, a reusable Environment and trusted project
  requirements. Evaluate Devbox/Nix alongside native provisioning. Prepare
  a clean base once, check it on restart and attach files without rerunning
  setup on every reconnect. Keep credentials and project data out of bases.
- Use fresh commands by default. Background processes and persistent
  terminals have handles, input and resumable output. A viewer disconnect
  leaves them running. A live process stays on its original Computer.
  Reuse the Rust Host and holder for machine execution. Fly.io Sprites is
  the first managed provider.
- Authorize the operation against the original target. On a move, keep the
  existing approval there and revalidate its grant and revision before
  execution. Changing the target requires fresh approval.
- Prefer MCP Connections for external services. Start transparent shell
  authentication with Git. A Connection chooses its broker, which can run
  in the cloud or on a trusted Computer. Keep credentials outside the model,
  journal and Working Tree.

## Consequences

A Computer may hold the only recoverable copy of an edit. A process exit,
a published revision and permission to release a lease are distinct events.
Even a cancelled build may have generated useful files. Retain unsynced work
on conflicts or interruptions. Idle cleanup must respect active leases,
pending changes and permanent directories.

The [compute contract](../../protocol/compute/README.md) and its simulated
provider are the first step (WVE-318). Live providers, provisioning,
PandoFS, Connections, placement, clients and cross-machine validation follow
in WVE-319 through WVE-326.
