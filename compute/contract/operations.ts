// Operation shapes used by both the standalone validator and the public catalog.
export const string = { type: "string", minLength: 1 } as const;
export const boolean = { type: "boolean" } as const;
export const integer = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER } as const;
export const threadId = { ...string, pattern: "^wt-[A-Za-z0-9_-]{22}$" };
export const project = {
  ...string,
  description: "A cloud Project ID from project.list. Omit for the original Working Tree.",
};
export function operation<
  const R extends string,
  const P extends Record<string, object>,
  const O extends (keyof P)[] = [],
>(
  description: string,
  access: "self" | "read" | "command" | "decision" | "owner",
  output: R,
  properties: P,
  optional?: O,
) {
  const required = Object.keys(properties).filter((k) => !optional?.includes(k)) as Exclude<
    keyof P,
    O[number]
  >[];
  return {
    description,
    access,
    output,
    input: { type: "object", properties, required, additionalProperties: false },
  };
}

export const key = { ...string, description: "Unique command key. Reuse with identical arguments on retry." };
export const commandOperations = {
  "compute.inventory": operation(
    "List named Computers and availability without waking them.",
    "owner",
    "command",
    {},
  ),
  "compute.attachments": operation(
    "List persistent Working Tree attachments.",
    "owner",
    "command",
    { computer: string },
    ["computer"],
  ),
  "compute.attach": operation(
    "Attach or synchronize a Working Tree at the current or required revision.",
    "owner",
    "command",
    { computer: string, tree: string, key, revision: integer },
    ["revision"],
  ),
  "compute.detach": operation(
    "Detach a clean, idle Working Tree. Its files remain in Weave.",
    "owner",
    "command",
    { computer: string, tree: string, key },
  ),
  "compute.exec": operation(
    "Run on the named Computer. Omit tree for machine storage. Keep the key for exact retries. A bounded wait never cancels work.",
    "owner",
    "command",
    {
      computer: string,
      command: string,
      key,
      pty: boolean,
      tree: string,
      revision: integer,
      waitMs: integer,
    },
    ["key", "pty", "tree", "revision", "waitMs"],
  ),
  "compute.commands": operation(
    "List command activity, newest first.",
    "owner",
    "command",
    { computer: string, before: integer },
    ["computer", "before"],
  ),
  "compute.status": operation("Inspect a command by its durable ID.", "owner", "command", { id: string }),
  "compute.wait": operation(
    "Wait up to 10 seconds for a command. Timeout leaves it running.",
    "owner",
    "command",
    { id: string, waitMs: integer },
    ["waitMs"],
  ),
  "compute.output": operation(
    "Replay command output from a byte cursor or request a PTY screen.",
    "owner",
    "command",
    { id: string, cursor: integer, screen: boolean },
    ["cursor", "screen"],
  ),
  "compute.stop": operation("Request cancellation and retain the final publication.", "owner", "command", {
    id: string,
    key,
  }),
  "compute.input": operation(
    "Send input once to a command at the current ownership epoch.",
    "owner",
    "command",
    { id: string, key, epoch: integer, text: string },
  ),
  "compute.resize": operation("Resize a PTY at the current epoch.", "owner", "command", {
    id: string,
    key,
    epoch: integer,
    columns: integer,
    rows: integer,
  }),
  "compute.handoff": operation(
    "Hand input back to a permitted controller or reclaim it.",
    "owner",
    "command",
    { id: string, key, epoch: integer, threadId },
    ["threadId"],
  ),
  "compute.extend": operation(
    "Extend a managed command within its original budget.",
    "owner",
    "command",
    { id: string, key, hours: integer, keepAlive: boolean },
    ["hours", "keepAlive"],
  ),
};

export const processOperations = {
  "process.resources": operation(
    "List authorized launch choices without provisioning a Computer.",
    "owner",
    "processResources",
    { project },
    ["project"],
  ),
  "process.list": operation(
    "List accessible Processes, newest first. Use before for the next page.",
    "read",
    "processes",
    { before: integer },
    ["before"],
  ),
  "process.plan": operation(
    "Review an exact launch. For a specific choice pass its ID and expected revision from process.resources instead of tree. Omit command for a persistent Terminal.",
    "owner",
    "plan",
    {
      key,
      project,
      command: string,
      background: boolean,
      shell: string,
      script: string,
      name: string,
      tree: string,
      choice: string,
      expected: string,
    },
    ["project", "command", "background", "shell", "script", "name", "tree", "choice", "expected"],
  ),
  "process.start": operation(
    "Accept one unchanged launch plan by ID and approval reference.",
    "owner",
    "process",
    { id: string, approval: string },
  ),
  "process.inspect": operation(
    "Inspect placement, input control, spending, deadline, exit and publication.",
    "read",
    "process",
    { id: string },
  ),
  "process.logs": operation(
    "Attach at a byte cursor. Read bounded base64 output or a VT snapshot.",
    "read",
    "logs",
    { id: string, cursor: integer, screen: boolean },
    ["cursor", "screen"],
  ),
  "process.input": operation(
    "Send text once at the observed control epoch. Person input takes control.",
    "command",
    "process",
    { id: string, key, epoch: integer, text: string },
  ),
  "process.resize": operation("Resize a Terminal you control.", "command", "process", {
    id: string,
    key,
    epoch: integer,
    columns: integer,
    rows: integer,
  }),
  "process.handoff": operation(
    "Give control to one Thread. Omit threadId to reclaim it.",
    "owner",
    "process",
    { id: string, key, epoch: integer, threadId },
    ["threadId"],
  ),
  "process.stop": operation("Stop the Process and publish its edits.", "command", "process", {
    id: string,
    key,
  }),
  "process.background": operation("Let a fresh command outlive its originating turn.", "command", "process", {
    id: string,
    key,
  }),
  "process.extend": operation(
    "Add whole hours or enable budgeted automatic renewal.",
    "command",
    "process",
    { id: string, key, hours: integer, keepAlive: boolean },
    ["hours", "keepAlive"],
  ),
};
