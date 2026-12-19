// Public Weave operations, independent of the app, transport and Pi.
// Each consumer supplies its own trusted caller. Arguments never select a role.
import type {
  Cursor,
  CloudProject,
  ComputePolicy,
  ComputerRegistration,
  ComputeResult,
  CommandResult,
  GitResult,
  ProjectThread,
  Body,
  Item,
  NamedThread,
  TurnOutcome,
  ProcessResult,
  TreeResult,
  ResourceChoices,
  TemplateDefinition,
  TemplateVersion,
} from "../thread/v2.ts";

const string = { type: "string", minLength: 1 } as const;
const data = {
  type: "string",
  minLength: 0,
  description: "Base64 file contents, at most 256 KiB decoded.",
} as const;
const boolean = { type: "boolean" } as const;
const threadId = { ...string, pattern: "^wt-[A-Za-z0-9_-]{22}$" };
const after = {
  type: "object",
  properties: {
    generation: string,
    entryId: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
  },
  required: ["generation", "entryId"],
  additionalProperties: false,
} as const;
const integer = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER } as const;
const definition = {
  type: "object",
  properties: {
    instructions: { type: "string", maxLength: 4096 },
    provider: string,
    modelId: string,
    tools: { type: "array", uniqueItems: true, items: string },
    environment: { anyOf: [string, { type: "null" }] },
    compute: { anyOf: [string, { type: "null" }] },
    requests: integer,
    tokens: integer,
  },
  required: ["instructions", "provider", "modelId", "tools", "environment", "compute", "requests", "tokens"],
  additionalProperties: false,
} as const;
const template = { ...string, description: "An exact Template revision, e.g. reviewer@2." };
const registration = {
  type: "object",
  properties: {
    id: string,
    origin: string,
    publicKey: string,
    os: string,
    arch: string,
    tools: { type: "array", items: string, maxItems: 64, uniqueItems: true },
    hardware: { type: "array", items: string, maxItems: 32, uniqueItems: true },
  },
  required: ["id", "origin", "publicKey", "os", "arch", "tools", "hardware"],
  additionalProperties: false,
} as const;
const computePolicy = {
  type: "object",
  properties: {
    computers: { type: "array", items: string, maxItems: 32, uniqueItems: true },
    permissions: {
      type: "array",
      items: {
        type: "string",
        enum: ["inspect", "logs", "run", "background", "stop", "terminal", "control", "readFiles", "editFiles"],
      },
      uniqueItems: true,
    },
    treeAccess: { type: "string", enum: ["none", "read", "write"] },
    expiresAt: {
      ...integer,
      minimum: 1,
      maximum: 8640000000000000,
      description: "Absolute expiry in Unix milliseconds.",
    },
    maxConcurrent: { ...integer, minimum: 1, maximum: 64 },
    maxSeconds: { ...integer, minimum: 1, maximum: 3600 },
    maxRuns: { ...integer, minimum: 1 },
    budgetMicros: integer,
    automatic: boolean,
    allowMetered: boolean,
    trustShared: boolean,
  },
  required: [
    "computers",
    "permissions",
    "treeAccess",
    "expiresAt",
    "maxConcurrent",
    "maxSeconds",
    "maxRuns",
    "budgetMicros",
    "automatic",
    "allowMetered",
    "trustShared",
  ],
  additionalProperties: false,
} as const;
type Field =
  | typeof registration
  | typeof computePolicy
  | typeof string
  | typeof data
  | typeof boolean
  | typeof after
  | typeof integer
  | typeof definition;
type Outputs = {
  command: CommandResult;
  computers: Extract<ComputeResult, { kind: "computers" }>;
  computeGrant: Extract<ComputeResult, { kind: "grant" }>;
  computeLink: Extract<ComputeResult, { kind: "linkRequest" }>;
  computeGrants: Extract<ComputeResult, { kind: "grants" }>;
  computeReviews: Extract<ComputeResult, { kind: "approvals" }>;
  computeDecision: Extract<ComputeResult, { kind: "decision" }>;
  projects: { projects: CloudProject[]; links: ProjectThread[] };
  project: { key: string; project: CloudProject };
  tree: TreeResult;
  git: GitResult;
  resources: ResourceChoices;
  processResources: Extract<ProcessResult, { kind: "resources" }>;
  templates: { refs: string[] };
  template: TemplateVersion;
  processes: Extract<ProcessResult, { kind: "list" }>;
  plan: Extract<ProcessResult, { kind: "plan" }>;
  process: Extract<ProcessResult, { kind: "status" }>;
  logs: Extract<ProcessResult, { kind: "logs" }>;
  bots: { bots: NamedThread[] };
  bot: NamedThread;
  botCreated: NamedThread & { key: string };
  run: Outputs["receipt"] & {
    outcome?: TurnOutcome | { kind: "waiting"; requestId: string; turnId: string } | { kind: "timedOut" };
    text?: string;
  };
  identity:
    | { caller: "person"; dispatcherId: string; device: { id: string; name: string } | null }
    | { caller: "agent"; threadId: string; turnId?: string; home: string | null };
  created: { key: string; threadId: string };
  managed: { accepted: true; threadId: string; key: string; generation: string };
  threadIds: { threadIds: string[] };
  snapshot: {
    threadId: string;
    state: Extract<Body, { kind: "state" }>;
    lastAssistant: string | null;
    request: Extract<Item, { kind: "question" | "toolProposed" }> | null;
  };
  stream: Extract<Body, { kind: "state" | "entry" }>;
  receipt: { accepted: true; threadId: string; turnId: string; generation: string; key: string };
};
function operation<
  const R extends keyof Outputs,
  const P extends Record<string, Field>,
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

const key = { ...string, description: "Unique command key. Reuse with identical arguments on retry." };
const generation = {
  ...string,
  description: "Only act on this incarnation of the Thread. Pin it when retrying.",
};
const wait = {
  detach: { ...boolean, description: "Return immediately after admission." },
  timeout: { ...string, description: "Maximum wait after admission, e.g. 30s. Does not cancel work." },
};
const project = {
  ...string,
  description: "A cloud Project ID from project.list. Omit for the original Working Tree.",
};
const cloudId = { ...string, description: "A named cloud Project ID from project.list." };
export const operations = {
  "git.status": operation(
    "Inspect local Git branches, pending work and changes in this Project.",
    "owner",
    "git",
    { project: cloudId, revision: string, offset: integer },
    ["revision", "offset"],
  ),
  "git.diff": operation(
    "Inspect a file at a Working Tree revision against the current commit.",
    "owner",
    "git",
    { project: cloudId, revision: string, head: string, path: string },
    ["head"],
  ),
  "git.github": operation(
    "Preview a GitHub import or link from an owner/repository and branch.",
    "owner",
    "git",
    { project: cloudId, repository: string, branch: string, keepLocal: boolean },
    ["branch", "keepLocal"],
  ),
  "git.commit": operation("Review a local commit of the complete Working Tree revision.", "owner", "git", {
    project: cloudId,
    revision: string,
    message: string,
    author: string,
    email: string,
  }),
  "git.branch": operation("Review creating and selecting a local branch.", "owner", "git", {
    project: cloudId,
    revision: string,
    name: string,
  }),
  "git.switch": operation("Review switching the shared Working Tree to a local branch.", "owner", "git", {
    project: cloudId,
    revision: string,
    name: string,
  }),
  "git.pull": operation("Review a fast-forward from the linked GitHub branch.", "owner", "git", {
    project: cloudId,
    revision: string,
  }),
  "git.push": operation("Review the exact remote, ref and commits before pushing.", "owner", "git", {
    project: cloudId,
    revision: string,
  }),
  "git.review": operation("Read another page of this Git review.", "owner", "git", {
    project: cloudId,
    approval: string,
    offset: integer,
  }),
  "git.apply": operation(
    "Approve this exact Git review. Repeat while progress is returned.",
    "owner",
    "git",
    { project: cloudId, approval: string },
  ),
  "git.abandon": operation(
    "Discard unpublished preparation after checking the exact receipt.",
    "owner",
    "git",
    { project: cloudId, approval: string },
  ),

  "project.list": operation("List cloud Projects and the Threads bound to them.", "owner", "projects", {}),
  "project.create": operation("Create a Project with its own private Working Tree.", "owner", "project", {
    key,
    name: string,
  }),
  "project.thread": operation(
    "Create a Thread permanently bound to a Project.",
    "owner",
    "created",
    { key, project, template },
    ["template"],
  ),
  "template.list": operation("List immutable Template revisions.", "owner", "templates", {}),
  "template.show": operation("Inspect an exact Template revision.", "owner", "template", { template }),
  "template.create": operation("Publish the first revision.", "owner", "template", {
    name: string,
    key,
    definition,
  }),
  "template.revise": operation("Publish the next revision from the current head.", "owner", "template", {
    name: string,
    base: integer,
    key,
    definition,
  }),
  "thread.useTemplate": operation(
    "Pin an exact revision on an idle Thread. Omit expected for an unpinned Thread.",
    "owner",
    "managed",
    { threadId, template, expected: string, generation, key },
    ["generation", "expected"],
  ),
  "thread.resources": operation(
    "Inspect the selected Working Tree, Environment and Computer and the available combinations.",
    "owner",
    "resources",
    { threadId },
  ),
  "thread.useResources": operation(
    "Select an offered combination by ID or use 'inherit' for Session or personal defaults. Pass the revision from thread.resources.",
    "owner",
    "managed",
    { threadId, choice: string, expected: string, key, generation },
    ["generation"],
  ),
  "tree.list": operation(
    "Browse the shared Working Tree. Pin revision when paging by offset. Omit path for the root.",
    "owner",
    "tree",
    { project, path: string, revision: string, offset: integer },
    ["project", "path", "revision", "offset"],
  ),
  "tree.read": operation(
    "Read a file as base64. Pin revision to read subsequent chunks at next.",
    "owner",
    "tree",
    { project, path: string, revision: string, offset: integer },
    ["project", "revision", "offset"],
  ),
  "tree.write": operation(
    "Create or replace one file at the exact expected Working Tree revision.",
    "owner",
    "tree",
    { project, path: string, expected: string, key, data, createOnly: boolean },
    ["project", "createOnly"],
  ),
  "tree.rename": operation(
    "Move one file to an unused path at the expected revision.",
    "owner",
    "tree",
    {
      project,
      path: string,
      expected: string,
      key,
      to: string,
    },
    ["project"],
  ),
  "tree.remove": operation(
    "Remove one file from the next revision. Retained history is unchanged.",
    "owner",
    "tree",
    { project, path: string, expected: string, key },
    ["project"],
  ),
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
  "compute.register": operation(
    "Register an opted-in Host's public identity and capabilities. A permanent shell runs with the Host account's permissions.",
    "owner",
    "computers",
    { registration },
  ),
  "compute.computers": operation(
    "List permanent Computers and their connection state.",
    "owner",
    "computers",
    {},
  ),
  "compute.unregister": operation(
    "Revoke the exact permanent Computer registration. Keep local files and its Host join.",
    "owner",
    "computers",
    { id: string, publicKey: string },
  ),
  "compute.reconnect": operation(
    "Ask an online Computer to reconnect without restarting running Processes.",
    "owner",
    "computers",
    { id: string },
  ),
  "compute.lookup": operation(
    "Review a browser link code on a paired device. This does not grant access.",
    "owner",
    "computeLink",
    { code: string },
  ),
  "compute.link": operation(
    "Trust this exact sign-in until revoked. Every session can edit all Projects and run commands as the OS user on all Computers without review.",
    "owner",
    "computeGrant",
    { request: string, name: string },
  ),
  "compute.issue": operation(
    "Bind one external connection to a Project. Supply only a SHA-256 credential fingerprint. Use weave compute grants issue to create a private credential file.",
    "owner",
    "computeGrant",
    { name: string, project: string, fingerprint: string, policy: computePolicy },
  ),
  "compute.connect": operation(
    "Approve one pending MCP connection from the Weave consent page using a fresh scoped grant.",
    "owner",
    "computeGrant",
    { name: string, project: string, request: string, policy: computePolicy },
  ),
  "compute.grants": operation(
    "List external Compute grants and shared usage.",
    "owner",
    "computeGrants",
    { before: integer },
    ["before"],
  ),
  "compute.grant": operation(
    "Inspect an external Compute grant without credentials.",
    "owner",
    "computeGrant",
    { id: string },
  ),
  "compute.narrow": operation(
    "Restrict this exact grant version. No expansion or reset.",
    "owner",
    "computeGrant",
    { id: string, version: integer, policy: computePolicy },
  ),
  "compute.revoke": operation("Permanently revoke an external connection.", "owner", "computeGrant", {
    id: string,
  }),
  "compute.approvals": operation(
    "Review commands awaiting the paired owner.",
    "owner",
    "computeReviews",
    { before: integer },
    ["before"],
  ),
  "compute.decide": operation(
    "Answer the reviewed command and target by ID and exact approval reference. Interactive control requires allowControl.",
    "owner",
    "computeDecision",
    { id: string, approval: string, allow: boolean, allowControl: boolean },
    ["allowControl"],
  ),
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
  "thread.run": operation(
    "Run one prompt, creating a Thread if omitted. Return the receipt and the selected turn's result.",
    "command",
    "run",
    { key, text: string, threadId, generation, ...wait },
    ["threadId", "generation", "detach", "timeout"],
  ),
  "bot.list": operation("List named long-lived Threads.", "read", "bots", {}),
  "bot.create": operation(
    "Name a new long-lived Thread with optional standing instructions.",
    "owner",
    "botCreated",
    { key, name: string, instructions: string, template },
    ["instructions", "template"],
  ),
  "bot.promote": operation(
    "Name an open personal Thread in place. Keeps its queue and decisions. Does not submit a prompt.",
    "owner",
    "botCreated",
    { key, threadId, name: string, instructions: string },
    ["instructions"],
  ),
  "bot.show": operation("Resolve a Bot name or Thread ID.", "read", "bot", { bot: string }),
  "bot.send": operation(
    "Run one prompt on the Bot's Thread. Uses the ordinary Pi queue and approvals.",
    "command",
    "run",
    { bot: string, text: string, key, generation, ...wait },
    ["generation", "detach", "timeout"],
  ),
  whoami: operation("Identify the authenticated caller and its context.", "self", "identity", {}),
  "thread.list": operation("List native Threads in scope.", "self", "threadIds", {}),
  "thread.create": operation(
    "Create a Thread without a home or compute.",
    "command",
    "created",
    { key, template },
    ["template"],
  ),
  "thread.setHome": operation(
    "Assign or move the home Session.",
    "owner",
    "managed",
    { threadId, sessionId: string, key, generation },
    ["generation"],
  ),
  "thread.detachHome": operation(
    "Detach the home without stopping work.",
    "owner",
    "managed",
    { threadId, key, generation },
    ["generation"],
  ),
  "thread.close": operation(
    "Stop work permanently. History stays readable.",
    "owner",
    "managed",
    { threadId, key, generation },
    ["generation"],
  ),
  "thread.inspect": operation("Read the live state and pending request.", "read", "snapshot", { threadId }),
  "thread.events": operation(
    "Replay public entries and state as JSON lines. Follow stays attached.",
    "read",
    "stream",
    { threadId, after, follow: boolean },
    ["after", "follow"],
  ),
  "thread.prompt": operation(
    "Queue text. The key also identifies the new turn.",
    "command",
    "receipt",
    { threadId, text: string, key, generation },
    ["generation"],
  ),
  "thread.steer": operation(
    "Add guidance to one active turn.",
    "command",
    "receipt",
    { threadId, turnId: string, text: string, key, generation },
    ["generation"],
  ),
  "thread.cancel": operation(
    "Stop one turn.",
    "command",
    "receipt",
    { threadId, turnId: string, key, generation },
    ["generation"],
  ),
  "thread.answer": operation(
    "Answer a pending question.",
    "decision",
    "receipt",
    { threadId, turnId: string, requestId: string, text: string, key, generation },
    ["generation"],
  ),
  "thread.decide": operation(
    "Allow or deny a specific proposal on its original target.",
    "decision",
    "receipt",
    { threadId, turnId: string, requestId: string, allow: boolean, key, generation },
    ["generation"],
  ),
};

export type Method = keyof typeof operations;
/** A stream yields one result per event. */
export type Output<M extends Method> = Outputs[(typeof operations)[M]["output"]];
type ValueOf<F> = F extends typeof registration
  ? ComputerRegistration
  : F extends typeof computePolicy
    ? ComputePolicy
    : F extends typeof definition
      ? TemplateDefinition
      : F extends typeof after
        ? Cursor
        : F extends typeof boolean
          ? boolean
          : F extends typeof integer
            ? number
            : string;
type Input<M extends Method> = (typeof operations)[M]["input"];
type Fields<M extends Method> = { [K in keyof Input<M>["properties"]]: ValueOf<Input<M>["properties"][K]> };
export type Args<M extends Method> = Partial<Fields<M>> &
  Pick<Fields<M>, Input<M>["required"][number] & keyof Fields<M>>;
export type Call = { [M in Method]: { method: M; args: Args<M> } }[Method];

export const childMethods = [
  "thread.list",
  "thread.create",
  "thread.inspect",
  "thread.prompt",
  "thread.cancel",
] as const;
// A delegated mutation must never infer a generation from whichever
// incarnation happens to reply at execution time.
type ChildMethod = (typeof childMethods)[number];
export type ChildCall = {
  [M in ChildMethod]: { method: M; args: M extends "thread.create" ? Args<M> : Required<Args<M>> };
}[ChildMethod];
export function catalog(caller: "person" | "agent" | "parent", processes = false) {
  return (Object.keys(operations) as Method[])
    .filter(
      (name) =>
        caller === "person" ||
        (processes && name.startsWith("process.") && operations[name].access !== "owner") ||
        operations[name].access === "self" ||
        (caller === "parent" && childMethods.some((m) => m === name)),
    )
    .map((name) => {
      const op = operations[name];
      if (caller === "parent" && (name === "thread.prompt" || name === "thread.cancel")) {
        return { name, ...op, input: { ...op.input, required: Object.keys(op.input.properties) } };
      }
      return { name, ...op };
    });
}
