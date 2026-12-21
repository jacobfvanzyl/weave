import type { ProcessChunk, ProcessState } from "./process.ts";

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
