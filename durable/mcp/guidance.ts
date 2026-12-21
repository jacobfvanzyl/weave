// Only describe tools this connection can discover. Names, paths,
// file contents and command output must never become server instructions.
import type { ComputeGrant } from "../../protocol/thread/v2.ts";

function sentences(...parts: (string | false)[]) {
  return parts.filter(Boolean).join(" ");
}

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
      ? "Example if both Computers are available. For Working Tree P, call weave_tree({project:P}) and weave_edit with project=P and base=head. Test with weave_exec({computer:'fly-sprite',tree:P,revision:saved.head.revision,command:'make test',key:K1}). Follow the ID with weave_wait. After success, verify info.published is still the current head.revision, then build with weave_exec({computer:'macbook',tree:P,revision:info.published,command:'make build',key:K2}). Use fresh keys for distinct operations."
      : "";
  return {
    instructions: sentences(
      (files || launch) &&
        "PandoFS hosts Working Trees independently of their optional Projects. The caller's local directory, including a VPS clone, is separate until imported or synced.",
      (files || launch) && selection,
      files && "Call weave_tree for the published head. File tools work without starting a Computer.",
      edit && "File saves publish directly to the shared tree.",
      inspect && "Call weave_computers({}) for the permitted IDs and limits.",
      launch && "Use only the requested Computer. Commands run as its OS user.",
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
      ? sentences(selection, revision, approval)
      : "Use weave_commands and weave_status to inspect existing commands. This connection cannot start a command.",
    exec: sentences(selection, revision, sync, approval),
    attachments:
      "weave_exec can reuse a replica. Always pass its tree ID and the intended revision. weave_attach only synchronizes files and sets no default.",
    outcome,
  };
}
