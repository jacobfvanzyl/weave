// Public wire contract. Only JSON data belongs here. Keep this module
// importable from clients without a runtime or SDK dependency.
export type Frame = { protocol: Protocol; threadId: string; body: Body };
export type Protocol = "weave.thread.v2";
// Private entries can leave gaps. entryId is an exact, nonnegative integer.
export type Cursor = { generation: string; entryId: number };
export type Body =
  | { kind: "attach"; after?: Cursor | null }
  | { kind: "command"; generation: string; key: string; turnId: string; action: Action }
  | { kind: "manage"; generation: string; key: string; change: Change }
  | /** Paired owner only. Private, connection-local responses never enter the transcript. */ {
      kind: "resource";
      generation: string;
      key: string;
      action: ResourceAction;
    }
  | { kind: "resourceResult"; key: string; result: ResourceResult }
  | { kind: "accepted"; key: string }
  | { kind: "rejected"; key: string; reason: Rejection }
  | { kind: "resetRequired"; head: Cursor }
  | { kind: "entry"; cursor: Cursor; item: Item }
  | /** Completes attach and replaces the entire live view, even at the same head. */ {
      kind: "state";
      head: Cursor;
      closed: boolean;
      home: string | null;
      template?: string | null;
      application?: ApplicationRef | null;
      active: string | null;
      pending: string | null;
      queued: Queued[];
      partial: string;
    };
export type Rejection =
  "staleGeneration" | "keyConflict" | "staleTurn" | "requestClosed" | "forbidden" | "inferenceBlocked" | "invalid";
export type Queued =
  { kind: "input"; turnId: string; text: string } | { kind: "steer"; turnId: string; text: string };
export type Item =
  | { kind: "input"; turnId: string; text: string; attachments?: Attachment[] | null }
  | { kind: "steer"; turnId: string; text: string; attachments?: Attachment[] | null }
  | /** In conversation order, belongs to the preceding input. */ { kind: "assistant"; text: string }
  | { kind: "question"; turnId: string; requestId: string; question: string }
  | { kind: "answer"; turnId: string; requestId: string; answer: Answer }
  | {
      kind: "toolProposed";
      turnId: string;
      tool: string;
      callId: string;
      summary: string;
      approvalId?: string | null;
    }
  | { kind: "toolStarted"; turnId: string; callId: string; processId?: string | null }
  | {
      kind: "toolEnded";
      turnId: string;
      callId: string;
      outcome: ToolOutcome;
      content: Content[];
      visual?: Visual | null;
      edit?: string | null;
      media?: Attachment | null;
    }
  | { kind: "turnEnded"; turnId: string; outcome: TurnOutcome };
/** Immutable metadata. The original entry and an owner proof are required for bytes. */
export type Visual = {
  handle: string;
  revision: number;
  title: string;
  text: string;
  height?: number | null;
  bytes: number;
  sha256: string;
};
export type Attachment = { id: string; mediaType: string; name: string; bytes: number };
/** A complete, independently granted combination. A null Computer uses placement policy. */
export type ResourceOption = {
  id: string;
  tree: string;
  label: string;
  directory: string;
  environment: string | null;
  version: string | null;
  profile: string | null;
  computer: string | null;
};
/** Only visible to a paired owner. Revision covers the selection and offered combinations. */
export type ResourceChoices = {
  revision: string;
  source: ResourceSource;
  selected: string | null;
  inherited: string | null;
  options: ResourceOption[];
};
export type ResourceSource = "default" | "session" | "thread" | "unavailable";
export type ResourceAction =
  | { kind: "resources" }
  | { kind: "visual"; entryId: number; handle: string; revision: number; sha256: string }
  | { kind: "attachment"; entryId: number; id: string; offset: number }
  | {
      kind: "upload";
      id: string;
      mediaType: string;
      name: string;
      offset: number;
      size: number;
      data: string;
    }
  | { kind: "tree"; expected?: string | null }
  | { kind: "related" }
  | { kind: "directory"; path: string; hidden: boolean; expected?: string | null }
  | { kind: "file"; path: string; ticket?: string | null; expected?: string | null }
  | { kind: "edit"; entryId: number }
  | { kind: "changes"; source: ReviewSource; path?: string | null; expected?: string | null };
export type ResourceResult =
  | { kind: "resources"; choices: ResourceChoices }
  | { kind: "unavailable" }
  | { kind: "visual"; html: string }
  | { kind: "attachment"; data: string }
  | { kind: "upload"; next: number }
  | { kind: "related"; parent: string | null; children: string[] }
  | { kind: "directory"; directories: string[]; files: string[]; truncated: boolean }
  | { kind: "tree"; tree: string; directory: string; repo?: string | null; branch?: string | null }
  | {
      kind: "file";
      path: string;
      size: number;
      revision: string;
      ticket?: string | null;
      data?: string | null;
    }
  | { kind: "edit"; path: string; before: string; after: string }
  | { kind: "changes"; review: Review };
export type ReviewSource =
  { kind: "working" } | { kind: "branch"; name: string } | { kind: "commit"; oid: string };
export type ChangeKind =
  "added" | "deleted" | "modified" | "renamed" | "untracked" | "typeChanged" | "conflict";
export type ChangedFile = { path: string; previousPath?: string | null; kind: ChangeKind };
export type ReviewCommit = { oid: string; subject: string };
export type ComparisonState = "ready" | "binary" | "tooLarge" | "unavailable" | "conflict";
export type FileComparison = {
  path: string;
  revision: string;
  state: ComparisonState;
  before?: string | null;
  after?: string | null;
};
export type Review = {
  repo: string;
  worktree: string;
  base?: string | null;
  head?: string | null;
  files: ChangedFile[];
  truncated: boolean;
  branches: string[];
  commits: ReviewCommit[];
  comparison?: FileComparison | null;
};
/** Queueing reserves the caller's turn ID. A steer targets exactly one running turn. */
export type Action =
  | { kind: "submit"; prompt: Content[] }
  | { kind: "steer"; prompt: Content[] }
  | { kind: "answer"; requestId: string; answer: Answer }
  | { kind: "cancel" };
/** Only public, replayable material belongs in a Thread. References grant no access. */
export type Content = { kind: "text"; text: string } | { kind: "attachment"; id: string; mediaType: string };
export type Answer = { kind: "text"; text: string } | { kind: "decision"; allow: boolean };
export type ToolOutcome =
  | "succeeded"
  | "failed"
  | "cancelled"
  | /** Execution may have taken effect. Never automatically repeat it. */ "unknown";
export type TurnOutcome =
  | { kind: "completed" }
  | { kind: "cancelled" }
  | { kind: "failed"; message: string }
  | { kind: "interrupted" };

/** Owner-only changes are independent of any turn. */
export type Change =
  | { kind: "useResources"; choice: string; expected: string }
  | { kind: "setHome"; sessionId: string }
  | { kind: "detachHome" }
  | { kind: "useTemplate"; template: string; expected: string | null }
  | { kind: "close" };
/** A portable request for capabilities. Names here never grant access. */
export type TemplateDefinition = {
  instructions: string;
  provider: string;
  modelId: string;
  tools: string[];
  environment: string | null;
  compute: string | null;
  requests: number;
  tokens: number;
};
export type ApplicationRef = { application: string; binding: string; version: number };
export type TemplateVersion = { id: string; definition: TemplateDefinition };
/** Separate authenticated directory channel. No Thread has to exist yet. */
export type NamedThread = { threadId: string; name: string };
/** The owner's directory projection. A decision is a locator, never permission to act. */
export type ThreadOverview = {
  threadId: string;
  bot: string | null;
  /** A hint for owner controls. The authority checks again when naming. */
  canTurnIntoBot?: boolean | null;
  title: string | null;
  updatedAt: number;
  activity: ThreadActivity;
  decision: DecisionRef | null;
};
export type ThreadActivity = "idle" | "running" | "closed" | "waiting";
export type DecisionRef = { generation: string; requestId: string; kind: DecisionKind };
export type DecisionKind = "question" | "approval";
/** A personal cloud Project has a dedicated tree. The original Working Tree remains the default. */
export type CloudProject = { id: string; name: string; createdAt: number };
export type ProjectThread = { project: string; threadId: string };
/** Repository controls belong to the paired person. No bearer, local path or arbitrary URL. */
export type GitAction =
  | { kind: "status"; offset?: number | null; revision?: string | null }
  | { kind: "diff"; path: string; revision: string; head: string | null }
  | { kind: "github"; repository: string; branch?: string | null; keepLocal?: boolean | null }
  | { kind: "commit"; message: string; author: string; email: string; revision: string }
  | { kind: "branch"; name: string; revision: string }
  | { kind: "switch"; name: string; revision: string }
  | { kind: "pull"; revision: string }
  | { kind: "push"; revision: string }
  | { kind: "review"; approval: string; offset: number }
  | { kind: "apply"; approval: string }
  | { kind: "abandon"; approval: string };
export type GitIntent = "github" | "commit" | "branch" | "switch" | "pull" | "push";
export type GitChange = "add" | "replace" | "delete" | "mode" | "keep" | "exclude";
export type GitAccess = "public" | "read" | "write" | "revoked" | "local";
export type GitLine = {
  path: string;
  commit?: string | null;
  action: GitChange;
  size: number;
  executable: boolean;
};
export type GitRef = { name: string; head: string | null; upstream: string | null };
export type GitRevision = { revision: number; revisionId: string };
export type GitReview = {
  approval: string;
  intent: GitIntent;
  repository: string | null;
  branch: string;
  current: string | null;
  target: string | null;
  base: GitRevision;
  message: string;
  author: string | null;
  email: string | null;
  additions: number;
  replacements: number;
  deletions: number;
  excluded: number;
  keepLocal: boolean;
  kept: number;
  bytes: number;
  commits: number;
};
export type GitSummary = {
  branch: GitRef;
  branches: GitRef[];
  repository: string | null;
  access: GitAccess;
  linked: boolean;
  ahead: number;
  base: GitRevision;
  changes: number;
  pending: string | null;
  author: string | null;
  email: string | null;
};
export type GitResult =
  | { kind: "status"; summary: GitSummary; entries: GitLine[]; next: number | null }
  | { kind: "diff"; path: string; revision: string; patch: string; binary: boolean; limited: boolean }
  | { kind: "review"; review: GitReview; entries: GitLine[]; next: number | null }
  | { kind: "progress"; approval: string; phase: string; completed: number; total: number }
  | { kind: "done"; intent: GitIntent; approval: string; branch: string; head: string | null; base: GitRevision }
  | { kind: "abandoned"; approval: string }
  | { kind: "refused"; reason: string; retryable: boolean };

/** Authority of one external connection. Every session using it shares its allowance. */
export type ComputePermission = "inspect" | "logs" | "run" | "background" | "stop" | "terminal" | "control" | "readFiles" | "editFiles";
export type ComputePolicy = {
  computers: string[];
  permissions: ComputePermission[];
  treeAccess: TreeAccess;
  expiresAt: number;
  maxConcurrent: number;
  maxSeconds: number;
  maxRuns: number;
  budgetMicros: number;
  automatic: boolean;
  allowMetered: boolean;
  trustShared: boolean;
};
export type TreeAccess = "none" | "read" | "write";
export type ComputeGrantState = "active" | "revoked" | "expired";
export type ComputeGrant = {
  id: string;
  name: string;
  /** Owner confirmed all current and future Projects and Computers until revocation. */
  personal?: boolean | null;
  /** An unfinished personal sign-in becomes unusable at this time. */
  signInUntil?: number | null;
  project: string;
  projectName: string;
  tree: string;
  version: number;
  createdAt: number;
  state: ComputeGrantState;
  policy: ComputePolicy;
  admitted: number;
  reservedMicros: number;
  active: number;
};
export type ComputeBilling = "fixed" | "simulated" | "metered";
/** Immutable details for one owner decision. No device, client or provider credentials. */
export type ComputeReview = {
  id: string;
  approval: string;
  grant: string;
  version: number;
  name: string;
  project: string;
  projectName: string;
  tree: string;
  directory: string;
  revision: number;
  computer: string;
  environment: string;
  profile: string;
  command: string;
  background: boolean;
  /** Present for a Terminal. True grants the connection input until owner takeover. */
  terminalControl?: boolean | null;
  limitMs: number;
  costMicros: number;
  billing: ComputeBilling;
  monthlyLimitMicros: number | null;
  shared: boolean;
  createdAt: number;
  expiresAt: number;
};
/** Public enrollment from a Host. Only a paired owner can add it to this installation. */
export type ComputerRegistration = {
  id: string;
  origin: string;
  publicKey: string;
  os: string;
  arch: string;
  tools: string[];
  hardware: string[];
};
export type RegisteredComputer = {
  registration: ComputerRegistration;
  registeredAt: number;
  lastConnected: number | null;
  online: boolean;
  revoked: boolean;
};
export type ComputeAction =
  | { kind: "lookup"; code: string }
  | { kind: "link"; request: string; name: string }
  | { kind: "register"; registration: ComputerRegistration }
  | { kind: "computers" }
  | { kind: "unregister"; id: string; publicKey: string }
  | { kind: "reconnect"; id: string }
  | { kind: "issue"; name: string; project: string; fingerprint: string; policy: ComputePolicy }
  | { kind: "connect"; name: string; project: string; request: string; policy: ComputePolicy }
  | { kind: "grants"; before?: number | null }
  | { kind: "grant"; id: string }
  | { kind: "narrow"; id: string; version: number; policy: ComputePolicy }
  | { kind: "revoke"; id: string }
  | { kind: "approvals"; before?: number | null }
  | { kind: "decide"; id: string; approval: string; allow: boolean; allowControl?: boolean | null };
export type ComputeResult =
  | { kind: "linkRequest"; request: string; name: string; callback: string; expiresAt: number }
  | { kind: "computers"; computers: RegisteredComputer[] }
  | { kind: "grants"; grants: ComputeGrant[]; before: number | null }
  | { kind: "grant"; grant: ComputeGrant }
  | { kind: "approvals"; approvals: ComputeReview[]; before: number | null }
  | { kind: "decision"; id: string; allow: boolean };

// Compute v1. Omit the tree to use private machine storage.
export type CommandAction =
  | { kind: "inventory" }
  | { kind: "attachments"; computer?: string | null }
  | { kind: "attach"; computer: string; tree: string; key: string; revision?: number | null }
  | { kind: "detach"; computer: string; tree: string; key: string }
  | { kind: "exec"; computer: string; command: string; key?: string | null; pty?: boolean | null; tree?: string | null; revision?: number | null; waitMs?: number | null }
  | { kind: "commands"; computer?: string | null; before?: number | null }
  | { kind: "status"; id: string }
  | { kind: "wait"; id: string; waitMs?: number | null }
  | { kind: "output"; id: string; cursor?: number | null; screen?: boolean | null }
  | { kind: "stop"; id: string; key: string }
  | { kind: "input"; id: string; key: string; epoch: number; text: string }
  | { kind: "resize"; id: string; key: string; epoch: number; columns: number; rows: number }
  | { kind: "handoff"; id: string; key: string; epoch: number; threadId?: string | null }
  | { kind: "extend"; id: string; key: string; hours?: number | null; keepAlive?: boolean | null };
export type NamedComputer = {
  id: string;
  os: string;
  arch: string;
  managed: boolean;
  available: boolean;
  limitCents: number | null;
};
export type TreeAttachment = {
  computer: string;
  tree: string;
  name: string;
  revision: number;
  explicit: boolean;
  busy: boolean;
};
export type CommandInfo = {
  id: string;
  name: string;
  computer: string;
  tree: string | null;
  revision: number | null;
  published: number | null;
  pty: boolean;
  state: ProcessState;
  exitCode: number | null;
  createdAt: number;
  startedAt: number | null;
  deadline: number | null;
  controller: string | null;
  epoch: number;
  detail: string;
};
export type CommandResult =
  | { kind: "inventory"; computers: NamedComputer[] }
  | { kind: "attachments"; attachments: TreeAttachment[] }
  | { kind: "attached"; attachment: TreeAttachment }
  | { kind: "detached"; computer: string; tree: string }
  | { kind: "commands"; commands: CommandInfo[]; before: number | null }
  | { kind: "execution"; info: CommandInfo; key?: string | null; output: ProcessChunk[]; next: number; gap: boolean; screen: string | null }
  | { kind: "waiting"; id: string; message: string }
  | { kind: "refused"; message: string };

export type DirectoryRequest =
  | { kind: "command"; action: CommandAction }
  | { kind: "compute"; action: ComputeAction }
  | { kind: "projectGit"; project: string; action: GitAction }
  | { kind: "projects" }
  | { kind: "createProject"; key: string; name: string }
  | { kind: "projectThread"; project: string; key: string; template?: string | null }
  | { kind: "projectTree"; project: string; action: TreeAction }
  | { kind: "projectProcess"; project: string; action: ProcessAction }
  | { kind: "features" }
  | { kind: "overview"; before: number | null }
  | { kind: "process"; action: ProcessAction }
  | { kind: "tree"; action: TreeAction }
  | { kind: "templates" }
  | { kind: "template"; template: string }
  | { kind: "publishTemplate"; key: string; name: string; base: number; definition: TemplateDefinition }
  | { kind: "create"; key: string; template?: string | null }
  | { kind: "list" }
  | { kind: "run"; key: string }
  | { kind: "createBot"; key: string; name: string; instructions: string; template?: string | null }
  | { kind: "turnIntoBot"; threadId: string; key: string; name: string; instructions: string }
  | { kind: "bots" };
export type DirectoryReply =
  | { kind: "command"; result: CommandResult }
  | { kind: "compute"; result: ComputeResult }
  | { kind: "projectGit"; project: string; result: GitResult }
  | { kind: "projects"; projects: CloudProject[]; links: ProjectThread[] }
  | { kind: "project"; key: string; project: CloudProject }
  | { kind: "features"; features: string[] }
  | { kind: "overview"; threads: ThreadOverview[]; before: number | null }
  | { kind: "templates"; refs: string[] }
  | { kind: "template"; version: TemplateVersion }
  | { kind: "process"; result: ProcessResult }
  | { kind: "tree"; result: TreeResult }
  | { kind: "bot"; key: string; bot: NamedThread }
  | { kind: "bots"; bots: NamedThread[] }
  | { kind: "created"; key: string; threadId: string }
  | { kind: "list"; threadIds: string[] }
  | { kind: "error"; message: string };

/** The paired person's shared Working Tree. Never accepts a bucket, URL or arbitrary object ID. */
export type TreeAction =
  | { kind: "list"; path?: string | null; revision?: string | null; offset?: number | null }
  | { kind: "read"; path: string; revision?: string | null; offset?: number | null }
  | { kind: "write"; path: string; expected: string; key: string; data: string; createOnly?: boolean | null }
  | { kind: "rename"; path: string; expected: string; key: string; to: string }
  | { kind: "remove"; path: string; expected: string; key: string };
export type TreeEntry =
  | { kind: "directory"; path: string }
  | { kind: "file"; path: string; size: number; executable: boolean };
export type TreeResult =
  | { kind: "list"; path: string; revision: string; items: TreeEntry[]; next: number | null }
  | { kind: "read"; path: string; revision: string; offset: number; data: string; size: number; executable: boolean; next: number | null }
  | { kind: "saved"; path: string; revision: string; key: string }
  | { kind: "refused"; reason: TreeRefusal };
export type TreeRefusal = "conflict" | "missing" | "invalid" | "forbidden" | "limit" | "unavailable";

/** Only the authenticated directory accepts person actions. References convey no authority. */
export type ProcessAction =
  | { kind: "resources" }
  | { kind: "list"; before?: number | null }
  | {
      kind: "plan";
      key: string;
      command?: string | null;
      background?: boolean | null;
      shell?: string | null;
      script?: string | null;
      name?: string | null;
      tree?: string | null;
      choice?: string | null;
      expected?: string | null;
    }
  | { kind: "start"; id: string; approval: string }
  | { kind: "inspect"; id: string }
  | { kind: "logs"; id: string; cursor?: number | null; screen?: boolean | null }
  | { kind: "input"; id: string; key: string; epoch: number; text: string }
  | { kind: "resize"; id: string; key: string; epoch: number; columns: number; rows: number }
  | { kind: "handoff"; id: string; key: string; epoch: number; threadId?: string | null }
  | { kind: "stop"; id: string; key: string }
  | { kind: "background"; id: string; key: string }
  | { kind: "extend"; id: string; key: string; hours?: number | null; keepAlive?: boolean | null };
export type ProcessMode = "command" | "background" | "terminal";
export type ProcessState =
  | "queued"
  | "starting"
  | "running"
  | "stopping"
  | "publishing"
  | "conflict"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "unknown";
export type ProcessInfo = {
  id: string;
  name: string;
  threadId: string | null;
  external?: string | null;
  mode: ProcessMode;
  state: ProcessState;
  computer: string;
  tree: string;
  directory: string;
  environment: string;
  revision: number;
  published: number | null;
  exitCode: number | null;
  createdAt: number;
  startedAt: number | null;
  deadline: number | null;
  warningAt: number | null;
  keepAlive: boolean;
  costMicros: number;
  hourMicros: number | null;
  maxCostMicros?: number | null;
  controller: string | null;
  epoch: number;
  input?: boolean | null;
  columns?: number | null;
  rows?: number | null;
  detail: string;
};
/** Stream bytes are base64. A gap requires a snapshot or an explicit warning. */
export type ProcessChunk = { stream: ProcessStream; data: string };
export type ProcessStream = "stdout" | "stderr" | "terminal";
export type ProcessResult =
  | { kind: "resources"; choices: ResourceChoices }
  | { kind: "plan"; id: string; approval: string; summary: string }
  | { kind: "list"; processes: ProcessInfo[]; before: number | null }
  | { kind: "status"; process: ProcessInfo }
  | {
      kind: "logs";
      process: ProcessInfo;
      output: ProcessChunk[];
      next: number;
      gap: boolean;
      screen: string | null;
    };
