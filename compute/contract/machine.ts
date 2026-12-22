import type { Computer, Exit, Output, Size } from "./index.ts";
import type { Price } from "./policy.ts";
import type { ComputerOptions, LeasedProvider } from "../engine/leased.ts";
import type { Database } from "../engine/database.ts";

/** The trusted machine configuration owns credentials and the mapping from
 * opaque folder references to paths. A command never supplies either. */
export type Description = Computer & {
  identity: string;
  wake: "never" | "on-demand";
  price: Price & { monthlyLimitMicros?: number };
  terminal: boolean;
  directories: boolean;
  maxRuntimeMs?: number;
};
export type Inspect = Omit<Description, "identity"> & {
  available: boolean;
  permissions: string[];
  busy: boolean;
  remainingMicros: number;
};
export type ProgramRequest = { argv: string[]; pty?: boolean } | { script: string; pty?: boolean };
export type Launch = {
  id: string;
  directory?: string;
  deadline?: number;
  size?: Size;
} & ProgramRequest;
export type Remote = {
  process: string;
  history?: string;
  stdout: number;
  stderr: number;
};
export type Page = {
  next: Remote;
  output: readonly Output[];
  gap?: boolean;
  // Only report an exit when no writer remains on a writable attachment.
  exit?: Exit;
  lost?: boolean;
};
export interface Machine {
  readonly description: Description;
  online(): boolean;
  // Opt in only when every operation, including release and stop, can
  // target an independent reservation across controller restarts.
  forCommand?(key: string): Machine;
  acquire(): Promise<void>;
  start(launch: Launch): Promise<Remote>;
  /** Only exact evidence for the original dispatch can recover a lost reply. */
  lookup?(id: string): Promise<Remote | null>;
  read(remote: Readonly<Remote>): Promise<Page>;
  stop(remote: Readonly<Remote>): Promise<void>;
  write?(remote: Readonly<Remote>, data: Uint8Array): Promise<void>;
  resize?(remote: Readonly<Remote>, size: Size): Promise<void>;
  release(): Promise<void>;
  close(): Promise<void>;
}

export type Work =
  | { kind: "directory"; reference: string; continuous?: boolean }
  | { kind: "hosted"; tree: string; revision: number; revisionId: string };
export type Binding = Readonly<{
  id: string;
  key: string;
  computer: string;
  identity: string;
  work: Work;
}>;
export type Delivery = {
  state:
    | "preparing"
    | "ready"
    | "unchanged"
    | "applied"
    | "secured"
    | "conflict"
    | "blocked"
    | "pending"
    | "discarded";
  input?: string;
  root?: string;
  published?: { revision: number; revisionId: string };
  conflicts?: string[];
  variants?: { id: string; path: string; local: string | null; remote: string | null }[];
  transferred?: number;
  returned?: number;
  readyMs?: number;
  // Controller wall time from final verification to the first writer barrier.
  executionMs?: number;
  returnMs?: number;
  publicationMs?: number;
};
export type Workspace = {
  // Synchronous validation before any lease, setup or cloud spend.
  accepts(description: Description, work: Work): boolean;
  // Stable across requests for the same writable checkout. Absence
  // conservatively serializes all attached work on this registration.
  ownershipKey?(work: Work): string;
  prepare(binding: Binding, current: () => boolean): Promise<Delivery>;
  // Verify exact input and destination just before dispatch. A folder
  // reference is private to the trusted adapter pair.
  verify(binding: Binding, input: string, current: () => boolean): Promise<string>;
  running?(binding: Binding, current: () => boolean): Promise<void>;
  capture(binding: Binding, input: string, current: () => boolean): Promise<Delivery>;
  resume(
    binding: Binding,
    current: () => boolean,
    choices?: Record<string, "local" | "remote">,
  ): Promise<Delivery>;
  // No program was dispatched. Never use this for a missing start reply.
  refused?(binding: Binding): Promise<void>;
  discard?(binding: Binding, root: string, current: () => boolean): Promise<Delivery>;
};

export type Hooks = {
  program(key: string): ProgramRequest;
  attached(key: string): boolean;
  prepare(key: string): Promise<void>;
  verify(key: string, current: () => boolean): Promise<string | undefined>;
  collecting?(key: string): boolean;
  running?(key: string): Promise<void>;
  capture(key: string): Promise<void>;
};
export type Registration = {
  description: Description;
  online(): boolean;
  db: Database;
  independent?: boolean;
  resumeFiles?<T>(key: string, operation: () => Promise<T>): Promise<T>;
  open(options: ComputerOptions, hooks: Hooks): LeasedProvider;
};
