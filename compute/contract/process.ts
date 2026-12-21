import type { ResourceChoices } from "./resources.ts";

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
