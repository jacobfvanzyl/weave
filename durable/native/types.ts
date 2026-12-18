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
import type { Execution } from "../../protocol/compute/index.ts";
import type { Decision } from "../../protocol/compute/policy.ts";
import type { Preview } from "../processes/contract.ts";
import type { ToolSpec, result, unknown } from "../waits.ts";

export type Command = Extract<Body, { kind: "command" }>;
export type Snapshot = Extract<Body, { kind: "state" }>;
export type OverviewUpdate = Pick<ThreadOverview, "title" | "activity" | "decision">;
export type Send = (frame: Frame) => void;
export type View = {
  connection?: object;
  owner?: boolean;
  attached?: boolean;
  attach(value: boolean): void;
  send: Send;
};
export type Placement = "worker" | "local";
export type Settings = {
  model: { provider: string; modelId: string };
  thinkingLevel: NonNullable<Agent["thinkingLevel"]>;
  requests: number;
  tokens: number;
  billing: string;
  data: string;
};
export type Grant = {
  settings: Settings;
  apiKey?: string;
  subscription?: import("@earendil-works/pi-ai").CredentialStore;
  // Only the Worker can obtain an access-only credential from its private binding.
  brokered?: true;
  /** Installation policy, independent of a Thread’s immutable model binding. */
  blocked?: boolean | (() => Promise<boolean>);
  provider: Parameters<ReturnType<typeof createModels>["setProvider"]>[0];
};
export type Selection = {
  tree?: string | null;
  directory?: string;
  environment?: string | null;
  compute?: string | null;
  computer?: string;
  environmentVersion?: string;
};
export type Target = Selection & {
  template?: string;
  instance?: string;
  approval?: boolean;
  process?: Preview;
  home?: string | null;
  grant?: string;
  revision?: number;
  revisionId?: string;
  placement?: Pick<Execution, "computer" | "profile" | "environment" | "access">;
  decision?: Decision;
};
export type Resolve = Selection & {
  home: string | null;
  // Pi's operation identity for binding a compute decision before approval.
  key?: string;
  name: string;
  args: JsonObject;
  minimumRevision?: number;
};
export type Receipt = {
  state: "succeeded" | "failed" | "cancelled" | "unknown" | "retry" | "publish";
  text?: string;
  revision?: number;
  notes?: string;
  page?: import("./publications.ts").Page;
  media?: import("./publications.ts").SavedMedia;
  preview?: { png: string; sha256: string; html?: string };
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
type Execute = (op: Operation, signal?: AbortSignal) => MaybeAsync<Receipt | null | undefined>;
export type Service = {
  caller?: string;
  resolve(request: Resolve): Target | null;
  describe(op: Operation): string;
  authorized(op: Operation): MaybeAsync<boolean>;
  start: Execute;
  publish?: Execute;
  reconcile?: Execute;
};
export type Services = {
  // Only explicit offers from the trusted service may be selected by the person.
  resources?(): readonly ResourceOption[];
  defaults?: Selection;
  session(id: string): Selection | null;
  preview?: import("./publications.ts").Previewer;
  displays?: Service;
  files: Service & {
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
    pin?(target: Target): Promise<{ revision: number; revisionId: string }>;
  };
  compute?: Service;
  processes?: Service & { preview(op: Operation): Promise<Preview> };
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
  report?: (head: Cursor, summary: OverviewUpdate) => MaybeAsync<void>;
  scope?: AgentScope;
  initialTemplate?: TemplateVersion;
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
  template?: TemplateVersion;
  threadId: string;
  generation: string;
  settings: Settings & { placement: Placement };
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
