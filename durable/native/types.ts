import type { Agent, TaskId, SubmissionId, Storage, JsonObject } from "@earendil-works/pi-durable";
import type { createModels } from "@earendil-works/pi-ai/models";
import type { Answer, Body, Cursor, Frame, Item } from "../../protocol/thread/v2.ts";
import type { Execution } from "../../protocol/compute/index.ts";
import type { ToolSpec, result, unknown } from "../waits.ts";

export type Command = Extract<Body, { kind: "command" }>;
export type Snapshot = Extract<Body, { kind: "state" }>;
export type Send = (frame: Frame) => void;
export type View = { owner?: boolean; attached?: boolean; attach(value: boolean): void; send: Send };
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
  provider: Parameters<ReturnType<typeof createModels>["setProvider"]>[0];
};
export type Selection = {
  tree?: string | null;
  directory?: string;
  environment?: string | null;
  compute?: string | null;
};
export type Target = Selection & {
  home?: string | null;
  grant?: string;
  revision?: number;
  revisionId?: string;
  placement?: Pick<Execution, "computer" | "profile" | "environment" | "access">;
};
export type Resolve = Selection & {
  home: string | null;
  name: string;
  args: JsonObject;
  minimumRevision?: number;
};
export type Receipt = {
  state: "succeeded" | "failed" | "cancelled" | "unknown" | "retry" | "publish";
  text?: string;
  revision?: number;
  notes?: string;
  retried?: boolean;
};
export type Call = {
  task: TaskId;
  name: string;
  args: JsonObject;
  callId: string;
  service?: "files" | "compute" | "mcp" | "children";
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
type Execute = (op: Operation) => MaybeAsync<Receipt | null | undefined>;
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
  session(id: string): Selection | null;
  files: Service & {
    // Select the grant synchronously. Resolve its revision outside Pi's commit.
    pin?(target: Target): Promise<{ revision: number; revisionId: string }>;
  };
  compute?: Service;
  children?: Pick<Service, "start" | "authorized" | "reconcile" | "publish">;
  mcp?: Service & { caller: string; tools: ToolSpec[]; available(name: string): boolean };
};
export type Sql = (statement: string, ...args: (string | number | null)[]) => Record<string, unknown>[];
export type Atomic = <T>(fn: () => T) => T;
export type Options = {
  instructions?: string;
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
};
export type PolicyState = {
  threadId: string;
  generation: string;
  settings: Settings & { placement: Placement };
  home: string | null;
  tree: string | null;
  closed: boolean;
  turn?: Turn;
  revisions?: { tree: string; revision: number }[];
};
type Event = Exclude<Item, { kind: "assistant" | "input" | "steer" }>;
type WithoutTurn<T> = T extends Event ? Omit<T, "turnId"> : never;
export type Append = (item: WithoutTurn<Event>) => void;
