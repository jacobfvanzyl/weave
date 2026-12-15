// Presentation types for recorded transcripts, rich message blocks and mock views.
// These describe display data only. Live requests are defined in host/protocol.ts.
import type { ToolKind } from '@/host/protocol';

export interface AgentRelease {
  name: string;
  version: string;
}

export interface Annotations {
  audience?: Role[] | null;
  lastModified?: string | null;
  priority?: number | null;
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export interface AudioContent {
  annotations?: Annotations | null;
  data: string;
  mimeType: string;
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export type AuthenticationRequired = -32000;

export interface AvailableCommand {
  name: string;
  description: string;
  input?: AvailableCommandInput | null;
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export type AvailableCommandInput = UnstructuredCommandInput;

export interface AvailableCommandsUpdate {
  availableCommands: AvailableCommand[];
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export interface BlobResourceContents {
  blob: string;
  mimeType?: string | null;
  uri: string;
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export interface BooleanPropertySchema {
  title?: string | null;
  description?: string | null;
  default?: boolean | null;
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export type ChangeKind = 'added' | 'modified' | 'deleted' | 'renamed' | 'untracked' | 'conflict' | 'typeChanged';

export interface ChangedFile {
  path: string;
  previousPath?: string | null;
  kind: ChangeKind;
}

export interface CompactionSummaryChunk {
  compactionId: string;
  content:
    | (TextContent & {
        type: 'text';
      })
    | (ImageContent & {
        type: 'image';
      })
    | (AudioContent & {
        type: 'audio';
      })
    | (ResourceLink & {
        type: 'resource_link';
      })
    | (EmbeddedResource & {
        type: 'resource';
      });
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export interface CompactionUpdate {
  compactionId: string;
  status: 'in_progress' | 'completed' | 'failed' | 'cancelled' | string;
  summary?: ContentBlock[] | null;
  error?: string | null;
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export type ComparisonState = 'ready' | 'binary' | 'tooLarge' | 'unavailable' | 'conflict';

export interface CompleteElicitationNotification {
  elicitationId: string;
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export interface ConfigOptionUpdate {
  configOptions: SessionConfigOption[];
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export interface Content {
  content:
    | (TextContent & {
        type: 'text';
      })
    | (ImageContent & {
        type: 'image';
      })
    | (AudioContent & {
        type: 'audio';
      })
    | (ResourceLink & {
        type: 'resource_link';
      })
    | (EmbeddedResource & {
        type: 'resource';
      });
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export type ContentBlock =
  | (TextContent & {
      type: 'text';
    })
  | (ImageContent & {
      type: 'image';
    })
  | (AudioContent & {
      type: 'audio';
    })
  | (ResourceLink & {
      type: 'resource_link';
    })
  | (EmbeddedResource & {
      type: 'resource';
    });

export interface ContentChunk {
  content:
    | (TextContent & {
        type: 'text';
      })
    | (ImageContent & {
        type: 'image';
      })
    | (AudioContent & {
        type: 'audio';
      })
    | (ResourceLink & {
        type: 'resource_link';
      })
    | (EmbeddedResource & {
        type: 'resource';
      });
  messageId?: MessageId | null;
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export interface Cost {
  amount: number;
  currency: string;
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export type CreateElicitationRequest = {
  message: string;
  _meta?: {
    [k: string]: unknown;
  } | null;
} & (
  | (ElicitationFormMode & {
      mode: 'form';
    })
  | (ElicitationUrlMode & {
      mode: 'url';
    })
  | ({
      mode: string;
    } & (ElicitationSessionScope2 | ElicitationRequestScope2))
);

export type CreateElicitationResponse = {
  _meta?: {
    [k: string]: unknown;
  } | null;
} & (
  | (ElicitationAcceptAction & {
      action: 'accept';
    })
  | {
      action: 'decline';
    }
  | {
      action: 'cancel';
    }
  | {
      action: string;
      [k: string]: unknown;
    }
);

export interface CurrentModeUpdate {
  currentModeId: string;
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export interface Diff {
  path: string;
  oldText?: string | null;
  newText: string;
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export interface ElicitationAcceptAction {
  content?: {
    [k: string]: ElicitationContentValue;
  } | null;
}

export type ElicitationContentValue = string | number | boolean | string[];

export type ElicitationFormMode = {
  requestedSchema: ElicitationSchema;
} & (ElicitationSessionScope | ElicitationRequestScope);

export type ElicitationPropertySchema =
  | (StringPropertySchema & {
      type: 'string';
    })
  | (NumberPropertySchema & {
      type: 'number';
    })
  | (IntegerPropertySchema & {
      type: 'integer';
    })
  | (BooleanPropertySchema & {
      type: 'boolean';
    })
  | (MultiSelectPropertySchema & {
      type: 'array';
    })
  | {
      type: string;
      [k: string]: unknown;
    };

export interface ElicitationRequestScope {
  requestId: null | number | string;
}

export interface ElicitationRequestScope1 {
  requestId: null | number | string;
}

export interface ElicitationRequestScope2 {
  requestId: null | number | string;
}

export interface ElicitationSchema {
  type?: ElicitationSchemaType & string;
  title?: string | null;
  properties?: {
    [k: string]: ElicitationPropertySchema;
  };
  required?: string[] | null;
  description?: string | null;
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export type ElicitationSchemaType = 'object';

export interface ElicitationSessionScope {
  sessionId: string;
  toolCallId?: ToolCallId | null;
}

export interface ElicitationSessionScope1 {
  sessionId: string;
  toolCallId?: ToolCallId | null;
}

export interface ElicitationSessionScope2 {
  sessionId: string;
  toolCallId?: ToolCallId | null;
}

export type ElicitationUrlMode = {
  elicitationId: string;
  url: string;
} & (ElicitationSessionScope1 | ElicitationRequestScope1);

export interface EmbeddedResource {
  annotations?: Annotations | null;
  resource: TextResourceContents | BlobResourceContents;
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export interface EnumOption {
  const: string;
  title: string;
  description?: string | null;
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export interface Error {
  code:
    | ParseError
    | InvalidRequest
    | MethodNotFound
    | InvalidParams
    | InternalError
    | RequestCancelled
    | AuthenticationRequired
    | ResourceNotFound
    | number;
  message: string;
  data?: {
    [k: string]: unknown;
  };
}

export interface ErrorStopReason {
  error?: Error | null;
}

export interface FileComparison {
  path: string;
  revision: string;
  state: ComparisonState;
  before?: string | null;
  after?: string | null;
}

export type IdleStateUpdate = {
  _meta?: {
    [k: string]: unknown;
  } | null;
  stopReason?: string | null;
} & (
  | {
      stopReason: 'end_turn';
    }
  | {
      stopReason: 'max_tokens';
    }
  | {
      stopReason: 'max_turn_requests';
    }
  | {
      stopReason: 'refusal';
    }
  | {
      stopReason: 'cancelled';
    }
  | (ErrorStopReason & {
      stopReason: 'error';
    })
  | {
      stopReason: string;
      [k: string]: unknown;
    }
  | None
);

export interface ImageContent {
  annotations?: Annotations | null;
  data: string;
  mimeType: string;
  uri?: string | null;
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export interface IntegerPropertySchema {
  title?: string | null;
  description?: string | null;
  minimum?: number | null;
  maximum?: number | null;
  default?: number | null;
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export type InternalError = -32603;

export type InvalidParams = -32602;

export type InvalidRequest = -32600;

export interface JournalPosition {
  journal: string;
  seq: number;
}

export type McpServerSource = 'other' | 'host' | 'config';

export type McpServerState = 'declared' | 'connected' | 'passed' | 'skipped' | 'unavailable' | 'other';

export interface McpServerStatus {
  name: string;
  source: McpServerSource;
  transport?: McpTransport | null;
  state: McpServerState;
  reason?: string | null;
}

export type McpTransport = ('stdio' | 'http' | 'sse' | 'other') | 'acp';

export type MessageId = string;

export type MethodNotFound = -32601;

export interface MultiSelectPropertySchema {
  title?: string | null;
  description?: string | null;
  minItems?: number | null;
  maxItems?: number | null;
  items:
    | (StringMultiSelectItems & {
        type: 'string';
      })
    | {
        type: string;
        [k: string]: unknown;
      }
    | TitledMultiSelectItems;
  default?: string[] | null;
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export interface None {
  stopReason?: null;
}

export interface Notice {
  severity: 'info' | 'warning' | 'error' | string;
  title: string;
  description?: string | null;
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export interface NumberPropertySchema {
  title?: string | null;
  description?: string | null;
  minimum?: number | null;
  maximum?: number | null;
  default?: number | null;
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export type ParseError = -32700;

export interface PermissionOption {
  optionId: string;
  name: string;
  kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always';
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export interface Plan {
  entries: PlanEntry[];
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export interface PlanEntry {
  content: string;
  priority: 'high' | 'medium' | 'low';
  status: 'pending' | 'in_progress' | 'completed';
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export interface PromptResponse {
  stopReason: 'end_turn' | 'max_tokens' | 'max_turn_requests' | 'refusal' | 'cancelled';
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export type QueuePause = 'cancelled' | 'failed' | 'interrupted';

export type RequestCancelled = -32800;

export interface RequestPermissionRequest {
  sessionId: string;
  toolCall: ToolCallUpdate;
  options: PermissionOption[];
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export interface RequiresActionStateUpdate {
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export interface ResourceLink {
  annotations?: Annotations | null;
  description?: string | null;
  mimeType?: string | null;
  name: string;
  size?: number | null;
  title?: string | null;
  uri: string;
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export type ResourceNotFound = -32002;

export interface ReviewCommit {
  oid: string;
  subject: string;
}

export interface ReviewResponse {
  repo: string;
  worktree: string;
  base?: string | null;
  head?: string | null;
  files: ChangedFile[];
  truncated: boolean;
  branches: string[];
  commits: ReviewCommit[];
  comparison?: FileComparison | null;
}

export type ReviewSource =
  | {
      kind: 'working';
    }
  | {
      name: string;
      kind: 'branch';
    }
  | {
      oid: string;
      kind: 'commit';
    };

export type Role = 'assistant' | 'user';

export interface RunningStateUpdate {
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export interface SessionCancelCapabilities {
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export interface SessionConfigBoolean {
  currentValue: boolean;
}

export type SessionConfigOption = {
  id: string;
  name: string;
  description?: string | null;
  category?: SessionConfigOptionCategory | null;
  _meta?: {
    [k: string]: unknown;
  } | null;
} & SessionConfigOption1;

export type SessionConfigOption1 =
  | (SessionConfigSelect & {
      type: 'select';
    })
  | (SessionConfigBoolean & {
      type: 'boolean';
    });

export type SessionConfigOptionCategory = 'mode' | 'model' | 'model_config' | 'thought_level' | string;

export interface SessionConfigSelect {
  currentValue: string;
  options: SessionConfigSelectOption[] | SessionConfigSelectGroup[];
}

export interface SessionConfigSelectGroup {
  group: string;
  name: string;
  options: SessionConfigSelectOption[];
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export interface SessionConfigSelectOption {
  value: string;
  name: string;
  description?: string | null;
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export type SessionId = string;

export interface SessionInfoUpdate {
  title?: string | null;
  updatedAt?: string | null;
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export interface SessionMessage {
  messageId: string;
  senderSessionId?: SessionId | null;
  recipientSessionId?: SessionId | null;
  senderMessageId?: MessageId | null;
  recipientMessageId?: MessageId | null;
  content?: ContentBlock[] | null;
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export interface SessionMessageChunk {
  messageId: string;
  content:
    | (TextContent & {
        type: 'text';
      })
    | (ImageContent & {
        type: 'image';
      })
    | (AudioContent & {
        type: 'audio';
      })
    | (ResourceLink & {
        type: 'resource_link';
      })
    | (EmbeddedResource & {
        type: 'resource';
      });
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export interface SessionMode {
  id: string;
  name: string;
  description?: string | null;
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export interface SessionModeState {
  currentModeId: string;
  availableModes: SessionMode[];
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export interface SessionNotification {
  sessionId: string;
  update:
    | (ContentChunk & {
        sessionUpdate: 'user_message_chunk';
      })
    | (ContentChunk & {
        sessionUpdate: 'agent_message_chunk';
      })
    | (ContentChunk & {
        sessionUpdate: 'agent_thought_chunk';
      })
    | (ToolCall & {
        sessionUpdate: 'tool_call';
      })
    | (ToolCallUpdate1 & {
        sessionUpdate: 'tool_call_update';
      })
    | (Plan & {
        sessionUpdate: 'plan';
      })
    | (AvailableCommandsUpdate & {
        sessionUpdate: 'available_commands_update';
      })
    | (CurrentModeUpdate & {
        sessionUpdate: 'current_mode_update';
      })
    | (ConfigOptionUpdate & {
        sessionUpdate: 'config_option_update';
      })
    | (SessionInfoUpdate & {
        sessionUpdate: 'session_info_update';
      })
    | (UsageUpdate & {
        sessionUpdate: 'usage_update';
      })
    | (Notice & {
        sessionUpdate: 'notice';
      })
    | (CompactionUpdate & {
        sessionUpdate: 'compaction_update';
      })
    | (CompactionSummaryChunk & {
        sessionUpdate: 'compaction_summary_chunk';
      })
    | (SubagentUpdate & {
        sessionUpdate: 'subagent_update';
      })
    | (SessionMessage & {
        sessionUpdate: 'session_message';
      })
    | (SessionMessageChunk & {
        sessionUpdate: 'session_message_chunk';
      });
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export interface SessionReference {
  sessionId: string;
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export type SessionUpdate =
  | (ContentChunk & {
      sessionUpdate: 'user_message_chunk';
    })
  | (ContentChunk & {
      sessionUpdate: 'agent_message_chunk';
    })
  | (ContentChunk & {
      sessionUpdate: 'agent_thought_chunk';
    })
  | (ToolCall & {
      sessionUpdate: 'tool_call';
    })
  | (ToolCallUpdate1 & {
      sessionUpdate: 'tool_call_update';
    })
  | (Plan & {
      sessionUpdate: 'plan';
    })
  | (AvailableCommandsUpdate & {
      sessionUpdate: 'available_commands_update';
    })
  | (CurrentModeUpdate & {
      sessionUpdate: 'current_mode_update';
    })
  | (ConfigOptionUpdate & {
      sessionUpdate: 'config_option_update';
    })
  | (SessionInfoUpdate & {
      sessionUpdate: 'session_info_update';
    })
  | (UsageUpdate & {
      sessionUpdate: 'usage_update';
    })
  | (Notice & {
      sessionUpdate: 'notice';
    })
  | (CompactionUpdate & {
      sessionUpdate: 'compaction_update';
    })
  | (CompactionSummaryChunk & {
      sessionUpdate: 'compaction_summary_chunk';
    })
  | (SubagentUpdate & {
      sessionUpdate: 'subagent_update';
    })
  | (SessionMessage & {
      sessionUpdate: 'session_message';
    })
  | (SessionMessageChunk & {
      sessionUpdate: 'session_message_chunk';
    });

export type StateUpdate =
  | (RunningStateUpdate & {
      state: 'running';
    })
  | (IdleStateUpdate & {
      state: 'idle';
    })
  | (RequiresActionStateUpdate & {
      state: 'requires_action';
    })
  | (UnknownStateUpdate & {
      state: 'unknown';
    })
  | {
      state: string;
      [k: string]: unknown;
    };

export type StopReason = 'end_turn' | 'max_tokens' | 'max_turn_requests' | 'refusal' | 'cancelled';

export type StringFormat = 'email' | 'uri' | 'date' | 'date-time';

export interface StringMultiSelectItems {
  enum: string[];
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export interface StringPropertySchema {
  title?: string | null;
  description?: string | null;
  minLength?: number | null;
  maxLength?: number | null;
  pattern?: string | null;
  format?: StringFormat | null;
  default?: string | null;
  enum?: string[] | null;
  oneOf?: EnumOption[] | null;
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export interface SubagentSessionCapabilities {
  cancel?: SessionCancelCapabilities | null;
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export interface SubagentUpdate {
  sessionId: string;
  title?: string | null;
  description?: string | null;
  capabilities?: SubagentSessionCapabilities | null;
  state?: StateUpdate | null;
  cwd?: string | null;
  additionalDirectories?: string[] | null;
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export interface Terminal {
  terminalId: string;
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export interface TerminalExitStatus {
  exitCode?: number | null;
  signal?: string | null;
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export type TerminalId = string;

export interface TextContent {
  annotations?: Annotations | null;
  text: string;
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export interface TextResourceContents {
  mimeType?: string | null;
  text: string;
  uri: string;
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export interface ThreadAgent {
  id: string;
  name: string;
  release?: AgentRelease | null;
}

export type ThreadEvent =
  | {
      visual: Visual;
      kind: 'visual';
    }
  | {
      notification: SessionNotification;
      kind: 'update';
    }
  | {
      threadId: SessionId;
      prompt: ContentBlock[];
      origin: TurnOrigin;
      queuedId?: string | null;
      turnId?: string | null;
      continues?: string | null;
      kind: 'turnStarted';
    }
  | {
      threadId: SessionId;
      prompt: ContentBlock[];
      origin: TurnOrigin;
      kind: 'turnSteered';
    }
  | {
      threadId: SessionId;
      response?: PromptResponse | null;
      error?: Error | null;
      kind: 'turnEnded';
    }
  | {
      terminalId: TerminalId;
      data: string;
      kind: 'terminalOutput';
    }
  | {
      terminalId: TerminalId;
      status: TerminalExitStatus;
      kind: 'terminalExit';
    }
  | {
      agent: ThreadAgent;
      previous?: AgentRelease | null;
      modes?: SessionModeState | null;
      configOptions?: SessionConfigOption[];
      failed?: string | null;
      kind: 'agentReopened';
    }
  | {
      reason: string;
      by?: TurnOrigin | null;
      kind: 'closed';
    }
  | {
      title: string;
      by?: TurnOrigin | null;
      kind: 'renamed';
    }
  | {
      successor: SessionId;
      by?: TurnOrigin | null;
      kind: 'continuedIn';
    }
  | {
      labels: string[];
      by?: TurnOrigin | null;
      kind: 'labelled';
    }
  | {
      text: string;
      kind: 'notice';
    }
  | {
      queuedId: string;
      prompt: ContentBlock[];
      origin: TurnOrigin;
      kind: 'queued';
    }
  | {
      queuedId: string;
      by?: TurnOrigin | null;
      kind: 'unqueued';
    }
  | {
      reason: QueuePause;
      kind: 'queuePaused';
    }
  | {
      by?: TurnOrigin | null;
      kind: 'queueResumed';
    }
  | {
      kind: 'unknown';
    };

export interface ThreadEventNotification {
  threadId: string;
  seq: number;
  at: number;
  event: ThreadEvent;
}

export interface TitledMultiSelectItems {
  anyOf: EnumOption[];
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export interface ToolCall {
  toolCallId: string;
  title: string;
  name?: string | null;
  kind?: ToolKind;
  status?: ToolCallStatus;
  content?: ToolCallContent[];
  locations?: ToolCallLocation[];
  rawInput?: {
    [k: string]: unknown;
  };
  rawOutput?: {
    [k: string]: unknown;
  };
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export type ToolCallContent =
  | (Content & {
      type: 'content';
    })
  | (Diff & {
      type: 'diff';
    })
  | (Terminal & {
      type: 'terminal';
    })
  | (SessionReference & {
      type: 'session';
    });

export type ToolCallId = string;

export interface ToolCallLocation {
  path: string;
  line?: number | null;
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export type ToolCallStatus = 'pending' | 'in_progress' | 'completed' | 'failed';

export interface ToolCallUpdate {
  toolCallId: string;
  kind?: ToolKind | null;
  status?: ToolCallStatus | null;
  title?: string | null;
  name?: string | null;
  content?: ToolCallContent[] | null;
  locations?: ToolCallLocation[] | null;
  rawInput?: {
    [k: string]: unknown;
  };
  rawOutput?: {
    [k: string]: unknown;
  };
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export interface ToolCallUpdate1 {
  toolCallId: string;
  kind?: ToolKind | null;
  status?: ToolCallStatus | null;
  title?: string | null;
  name?: string | null;
  content?: ToolCallContent[] | null;
  locations?: ToolCallLocation[] | null;
  rawInput?: {
    [k: string]: unknown;
  };
  rawOutput?: {
    [k: string]: unknown;
  };
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export type TurnOrigin =
  | {
      client: {
        name: string;
        id: string;
        device?: string | null;
      };
    }
  | {
      run: {};
    }
  | {
      thread: {
        threadId: SessionId;
        host?: string | null;
        hostName?: string | null;
        report?: boolean;
      };
    }
  | {
      service: {
        name: string;
        label: string;
        id: string;
      };
    };

export interface UnknownStateUpdate {
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export interface UnstructuredCommandInput {
  hint: string;
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export interface UsageUpdate {
  used: number;
  size: number;
  cost?: Cost | null;
  _meta?: {
    [k: string]: unknown;
  } | null;
}

export interface Visual {
  handle: string;
  revision: number;
  title: string;
  text: string;
  height?: number | null;
  sha256: string;
  bytes: number;
}
