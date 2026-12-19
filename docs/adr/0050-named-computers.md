---
status: accepted
date: 2026-12-19
---

# Run commands on named Computers

A person can check the architecture of a Mac without choosing a Project.
A Bot and a paired device can work on the same Project from different
Computers. Neither case needs a Session. Compute v1 (WVE-362) keeps the
ownership and safety boundaries of [ADR 0048](0048-computers-and-execution.md)
and replaces automatic placement and separate public Process modes in the
personal cloud installation.

## Decisions

- Choose a Computer by its registered ID. The service can wake the named
  private Sprite. It cannot create a replacement or choose a different
  Computer. A command uses the installed Environment on that Computer.
- Choose a Working Tree only for work that needs its files. With no tree,
  use the installation's private machine directory and skip PandoFS. The
  local OS account still has access outside that directory.
- Attach a Working Tree explicitly, or let the first command attach it.
  The service verifies the approved revision before execution, reuses
  verified content, and publishes edits on confirmed exit. Releasing a lease,
  detaching a tree and deleting a Project are distinct actions. Keep all
  recoverable data on an uncertain outcome.
- The app, CLI, Pi, Bots and MCP use the same execution authority. It records
  the caller, exact target, program, revision, approval and request key
  before dispatch. The service checks the caller's permissions and budget on
  admission. A request key identifies a single intent under that caller.
- A command has one durable ID. A bounded wait can return a completed result
  or a handle for later observation. An interactive Terminal is the same
  operation with a PTY. A Terminal Block displays the screen. Input authority
  is explicit and uses a generation number to reject stale input.
- A view can disappear without stopping work. Stop, publication, recovery
  and expiry belong to the service. Closing a turn can cancel the command it
  still awaits. The private Process records and compatibility routes remain
  available for existing work.

## Consequences

A user can follow commands under **Computers** and locate them in search.
The same Computer and tree share an execution checkout. Each checkout has
one writer at a time. Direct cloud edits can advance the head while a
command runs. On conflict the service retains the stopped copy for recovery.
This execution checkout is separate from opt-in continuous folder sync.

The rollout keeps long-lived personal links and previously granted scopes
distinct. A scoped client cannot use a tree-free command to evade its
Project boundary. Terminal input delegation still requires the owner's
approval. Provisioning, port forwarding, Services and Computer Templates
are outside this decision.
