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
  "staleGeneration" | "keyConflict" | "staleTurn" | "requestClosed" | "forbidden" | "invalid";
export type Queued =
  { kind: "input"; turnId: string; text: string } | { kind: "steer"; turnId: string; text: string };
export type Item =
  | { kind: "input"; turnId: string; text: string }
  | { kind: "steer"; turnId: string; text: string }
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
  | { kind: "toolEnded"; turnId: string; callId: string; outcome: ToolOutcome; content: Content[] }
  | { kind: "turnEnded"; turnId: string; outcome: TurnOutcome };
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
export type DirectoryRequest =
  | { kind: "process"; action: ProcessAction }
  | { kind: "templates" }
  | { kind: "template"; template: string }
  | { kind: "publishTemplate"; key: string; name: string; base: number; definition: TemplateDefinition }
  | { kind: "create"; key: string; template?: string | null }
  | { kind: "list" }
  | { kind: "run"; key: string }
  | { kind: "createBot"; key: string; name: string; instructions: string; template?: string | null }
  | { kind: "bots" };
export type DirectoryReply =
  | { kind: "templates"; refs: string[] }
  | { kind: "template"; version: TemplateVersion }
  | { kind: "process"; result: ProcessResult }
  | { kind: "bot"; key: string; bot: NamedThread }
  | { kind: "bots"; bots: NamedThread[] }
  | { kind: "created"; key: string; threadId: string }
  | { kind: "list"; threadIds: string[] }
  | { kind: "error"; message: string };

/** Only the authenticated directory accepts person actions. References convey no authority. */
export type ProcessAction =
  | { kind: "list"; before?: number | null }
  | {
      kind: "plan";
      key: string;
      command?: string | null;
      background?: boolean | null;
      shell?: string | null;
      name?: string | null;
      tree?: string | null;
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
