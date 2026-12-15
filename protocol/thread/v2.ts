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
  | { kind: "toolStarted"; turnId: string; callId: string }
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
export type Change = { kind: "setHome"; sessionId: string } | { kind: "detachHome" } | { kind: "close" };
/** Separate authenticated directory channel. No Thread has to exist yet. */
export type NamedThread = { threadId: string; name: string };
export type DirectoryRequest =
  | { kind: "create"; key: string }
  | { kind: "list" }
  | { kind: "run"; key: string }
  | { kind: "createBot"; key: string; name: string; instructions: string }
  | { kind: "bots" };
export type DirectoryReply =
  | { kind: "bot"; key: string; bot: NamedThread }
  | { kind: "bots"; bots: NamedThread[] }
  | { kind: "created"; key: string; threadId: string }
  | { kind: "list"; threadIds: string[] }
  | { kind: "error"; message: string };
