import type { Agent, TaskId, SubmissionId, Storage, JsonObject } from "@earendil-works/pi-durable";
import type { createModels } from "@earendil-works/pi-ai/models";
import type {
  Answer,
  Body,
  Cursor,
  Frame,
  Item,
  TemplateVersion,
  ResourceOption,
  ApplicationRef,
  ThreadOverview,
} from "../../protocol/thread/v2.ts";
import type {
  Receipt as ComputeReceipt,
  Service as ComputeService,
  Selection,
  Target as ComputeTarget,
  Resolve,
} from "../../compute/contract/service.ts";
import type { Preview } from "./processes.ts";
import type { ToolSpec, result, unknown } from "../waits.ts";

export type Command = Extract<Body, { kind: "command" }>;
export type Snapshot = Extract<Body, { kind: "state" }>;
export type OverviewUpdate = Pick<ThreadOverview, "title" | "activity" | "decision">;
export type Send = (frame: Frame) => void;
export type View = {
  connection?: object;
  signal?: AbortSignal;
  owner?: boolean;
  attached?: boolean;
  attach(value: boolean): void;
  send: Send;
};
export type Placement = "worker" | "local";
// Null is reserved for the private local Agent. Published Templates
// and application grants always require concrete budgets.
export type Budget = { requests: number | null; tokens: number | null };
export type BoundTemplate = {
  id: string;
  definition: Omit<TemplateVersion["definition"], keyof Budget> & Budget;
};
export type Settings = Budget & {
  model: { provider: string; modelId: string };
  thinkingLevel: NonNullable<Agent["thinkingLevel"]>;
  billing: string;
  data: string;
};
export type Inference = { model: string; effort: Exclude<Settings["thinkingLevel"], "off" | "minimal"> };
export type ModelOption = { model: string; efforts: Inference["effort"][] };
export type InferenceState = { revision: number; current: Inference; next?: Inference };
export type Grant = {
  /** Optional choices within this provider and billing route, supplied by the local owner. */
  choices?: () => Promise<ModelOption[]>;
  /** Exact previous local binding, used only to upgrade older Agent Threads. */
  legacyBudget?: { requests: number; tokens: number; instruction: string };
  settings: Settings;
  apiKey?: string;
  subscription?: import("@earendil-works/pi-ai").CredentialStore;
  // A broker supplies access-only ChatGPT plan credentials in its own placement.
  brokered?: Placement;
  /** Installation policy, independent of a Thread’s immutable model binding. */
  blocked?: boolean | (() => Promise<boolean>);
  provider: Parameters<ReturnType<typeof createModels>["setProvider"]>[0];
};
export type { Selection, Resolve };
export type Target = ComputeTarget & {
  attachment?: import("./resources.ts").ObjectRef;
  template?: string;
  instance?: string;
  approval?: boolean;
  process?: Preview;
  offered?: string[];
  revisionId?: string;
};
export type Receipt = ComputeReceipt & {
  notes?: string;
  page?: import("./publications.ts").Page;
  media?: import("./publications.ts").SavedMedia;
  preview?: { png: string; sha256: string; html?: string };
  pagedEdit?: string;
  firstChange?: number;
  shellCapture?: boolean;
  edit?: { path: string; before: string; after: string };
  retried?: boolean;
};
export type Call = {
  task: TaskId;
  name: string;
  args: JsonObject;
  callId: string;
  service?: "files" | "compute" | "processes" | "mcp" | "children" | "client" | "displays";
  key?: string;
  target?: Target;
  requestId?: string;
  answer?: Answer;
  pinning?: boolean;
  started?: boolean;
  retry?: number;
  publication?: Receipt;
  reply?: ReturnType<typeof result> | ReturnType<typeof unknown>;
};
export type Operation = Call & Required<Pick<Call, "service" | "key" | "target">>;
type MaybeAsync<T> = T | Promise<T>;
// A service may still be waiting for capacity after Pi records toolStarted.
// Withdraw the wait on cancellation. A launch receipt still has to settle.
export type Service = ComputeService<Operation, Receipt>;
type Pin = (target: Target) => Promise<{ revision: number; revisionId: string }>;
export type Services = {
  ownerFrameSize?: number;
  attachments?: import("./resources.ts").AttachmentStore;
  // A trusted workspace can cover a file or compute operation under its saved
  // grant. This skips the owner prompt only. Dispatch still checks authorization.
  preapproved?(op: Operation): boolean;
  // Only explicit offers from the trusted service may be selected by the person.
  /** Refresh an optional remote inventory before a person reads or changes it. */
  refreshResources?(): Promise<void>;
  resources?(selected?: string | null, focus?: string | null): readonly ResourceOption[];
  defaults?: Selection;
  session(id: string): Selection | null;
  preview?: import("./publications.ts").Previewer;
  displays?: Service;
  files: Service & {
    paging?: boolean;
    directory?(
      target: Target,
      name: string,
      hidden: boolean,
    ): Promise<{ directories: string[]; files: string[]; truncated: boolean }>;
    resource?(
      target: Target,
      path: string,
      offset: number,
      length: number,
    ): Promise<{ size: number; bytes: Uint8Array<ArrayBuffer> }>;
    review?(
      target: Target,
      source: import("../../protocol/thread/v2.ts").ReviewSource,
      path?: string,
    ): Promise<import("../../protocol/thread/v2.ts").Review>;
    repository?(target: Target): { repo: string; branch?: string } | undefined;
    // Select the grant synchronously. Resolve its revision outside Pi's commit.
    pin?: Pin;
  };
  compute?: Service & { pin?: Pin };
  processes?: Service & { named?: boolean; preview(op: Operation): Promise<Preview> };
  children?: Pick<Service, "start" | "authorized" | "reconcile" | "publish">;
  client?: Service & { caller: string; tools: ToolSpec[]; available(name: string): boolean };
  mcp?: Service & { caller: string; tools: ToolSpec[]; available(name: string): boolean };
};
export type Sql = (statement: string, ...args: (string | number | null)[]) => Record<string, unknown>[];
export type Atomic = <T>(fn: () => T) => T;
export type AgentScope = {
  ref: ApplicationRef;
  selection: Selection;
  signal: AbortSignal;
  active(): boolean;
  allows(name: string): boolean;
  reserve(tokens: number): boolean;
};
export type Options = {
  report?: (head: Cursor, summary: OverviewUpdate, tree?: string | null) => MaybeAsync<void>;
  scope?: AgentScope;
  initialTemplate?: BoundTemplate;
  resources?: Selection;
  resolveTemplate?: (id: string) => MaybeAsync<TemplateVersion | undefined>;
  related?: (generation: string) => MaybeAsync<{ parent: string | null; children: string[] }>;
  instructions?: string;
  /** Immutable once set. Read at the start of a personal turn, outside Pi's transaction. */
  standing?: (turnId: string) => MaybeAsync<string | null>;
  threadId: string;
  grant: Grant;
  services: (sql: Sql, atomic: Atomic, threadId: string) => MaybeAsync<Services>;
  broadcast: Send;
  background(work: Promise<void>): void;
};
export type Runtime = Options & {
  storage: Storage;
  placement: Placement;
  sql: Sql;
  atomic: Atomic;
  alarm(at: number | null): MaybeAsync<void>;
  resumeAfter?: Cursor;
};
export type Turn = {
  id: string;
  submission: SubmissionId;
  spent: number;
  call?: Call;
  cancel?: boolean;
  uncertain?: boolean;
  allowanceExhausted?: boolean;
};
export type PolicyState = {
  application?: ApplicationRef;
  standing?: string;
  template?: BoundTemplate;
  threadId: string;
  generation: string;
  settings: Settings & { placement: Placement };
  inference?: InferenceState;
  /** Includes summary requests and attempts whose transport outcome was lost. */
  reserved?: number;
  home: string | null;
  tree: string | null;
  selected?: ResourceOption;
  selectionKey?: string;
  closed: boolean;
  turn?: Turn;
  revisions?: { tree: string; revision: number }[];
};
type Event = Exclude<Item, { kind: "assistant" | "input" | "steer" }>;
type WithoutTurn<T> = T extends Event ? Omit<T, "turnId"> : never;
export type Append = (item: WithoutTurn<Event>) => void;
