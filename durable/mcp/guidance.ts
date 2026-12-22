// Only describe tools this connection can discover. Names, paths,
// file contents and command output must never become server instructions.
import type { ComputeGrant } from "../../protocol/thread/v2.ts";

export function sentences(...parts: (string | false | undefined)[]) {
  return parts.filter(Boolean).join(" ");
}

// These rules also reach clients that decide where to run before opening MCP.
// Keep them independent of the installation and the current inventory.
export const placement =
  "Honor explicit targets and project rules. Never silently switch targets. " +
  "Default to local coordination, editing and light checks. Prefer compatible managed Computers for heavy builds and tests " +
  "within permissions and cost limits. Check availability, OS, architecture and tools.";

export const directCheckout =
  "For a local checkout, prefer direct sync. Use `compute --json list` and `compute --json inspect NAME` locally. " +
  "On a fleet-enabled helper, remote names match weave_computers. The local target always runs on the caller. " +
  "Check availability, capabilities and lifetime. Require directories=true and file access. " +
  "Review uploads including untracked files. Keep secrets local. " +
  "Run `compute exec NAME --here -- PROGRAM [ARGS...]` at the checkout root to sync both ways without creating a hosted tree.";

export const directRecovery =
  "Separate checkouts can run in parallel. A second writer to one checkout waits. " +
  "Verify returned edits even on failure. Keep the local ID for `compute status ID` and `compute resume ID`. " +
  "Preserve conflicts. Never repeat the command through weave_exec.";

export const hostedCheckout =
  "Only publish with permission. Use weave_worktree_run for hosted Git sync of tracked edits both ways or weave_publish for upload only.";

export function guidance(
  grant: ComputeGrant,
  access: { projects: boolean; read: boolean; edit: boolean; commands: boolean },
) {
  const { projects, read, edit, commands } = access;
  const files = read || edit;
  const personal = !!grant.personal;
  const has = (p: ComputeGrant["policy"]["permissions"][number]) => grant.policy.permissions.includes(p);
  const inspect = commands && has("inspect");
  const run = commands && has("run");
  const terminal = commands && has("terminal");
  const launch = run || terminal;

  const selection = personal
    ? sentences(
        projects && "Choose a Working Tree ID from weave_projects. This legacy listing includes ungrouped trees. A Project group cannot select files.",
        files && "Pass it as project on every file call.",
        launch &&
          "Pass the same ID as tree on every weave_exec for that checkout. Omit tree only for private, unsynced Computer storage.",
      )
    : "This connection uses one granted Working Tree. Omit project and tree.";
  const revision = files
    ? personal
      ? "For a shared run, pin revision to the reviewed weave_tree head.revision or saved head.revision."
      : "Pass weave_tree head.revision as revision on every weave_exec."
    : "";
  const sync =
    "For a shared run, Weave automatically attaches or refreshes the Working Tree as the command's working directory. Use relative paths. Edits publish on confirmed exit, even on failure. A running shell does not receive live updates.";
  const approval = sentences(
    run &&
      (grant.policy.automatic
        ? "Ordinary commands run without owner review."
        : "Commands require owner approval."),
    terminal &&
      (run
        ? "Use pty for an interactive Terminal with explicit owner approval."
        : "Only interactive Terminals are available. Set pty to true and wait for owner approval."),
  );
  const outcome =
    "Check info.exitCode and info.published separately. On conflict or unknown outcome stop and recover the original command.";
  const useFiles = sentences(
    read && "Use weave_list and weave_read with the complete base.",
    edit &&
      `Use weave_write${read ? " or weave_edit" : ""} with the current head as base. A successful save returns the next head.`,
  );
  const example =
    personal && projects && read && edit && inspect && run
      ? "For Working Tree P, edit with weave_edit using the head from weave_tree({project:P}). Run weave_exec({computer:ID,tree:P,revision:saved.head.revision,command:COMMAND,key:KEY}) with the chosen ID. Follow with weave_wait. Before another command, verify info.published matches the current head.revision. Use fresh keys for distinct operations."
      : "";
  const choose = inspect && run ? placement : "";
  return {
    instructions: sentences(
      choose,
      inspect && "Call weave_computers({}) for the permitted IDs and limits.",
      (files || launch) &&
        "PandoFS hosts Working Trees independently of their optional Projects. The caller's local directory is separate until imported or synced.",
      (files || launch) && selection,
      files && "Call weave_tree for the published head. File tools work without starting a Computer.",
      edit && "File saves publish directly to the shared tree.",
      launch && "Use only the selected Computer. Commands run as its OS user.",
      launch && sync,
      launch && personal && "weave_attach is optional and sets no default.",
      launch && revision,
      approval,
      launch && outcome,
      example,
      launch && "Do not push to GitHub without explicit owner approval.",
    ),
    projects: selection,
    files: sentences(
      useFiles,
      launch &&
        (personal
          ? "For weave_exec use this Working Tree ID as tree."
          : "weave_exec uses this granted Working Tree."),
      launch && revision,
    ),
    computers: launch
      ? sentences(choose, selection, revision, approval)
      : "Use weave_commands and weave_status to inspect existing commands. This connection cannot start a command.",
    exec: sentences(choose, selection, revision, sync, approval),
    attachments:
      "weave_exec can reuse a replica. Always pass its tree ID and the intended revision. weave_attach only synchronizes files and sets no default.",
    outcome,
  };
}
