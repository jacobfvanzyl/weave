// Internal TypeScript contract between Weave and an execution provider.
// A trusted caller authorizes each operation. IDs are references, never credentials.
export type Environment = Readonly<{ id: string; version: string }>;
export type Capabilities = Readonly<{
  os: string;
  arch: string;
  tools: string[];
  hardware?: string[];
}>;
export type ComputeProfile = Readonly<{
  id: string;
  trust: string;
  requires: Partial<Capabilities>;
  maxCpus?: number;
  maxMemoryMiB?: number;
}>;

export type Computer = Readonly<{
  id: string;
  lifetime: "permanent" | "managed";
  capabilities: Capabilities;
}>;

export type Size = Readonly<{ columns: number; rows: number }>;
export type Program =
  | { mode: "command" | "background"; command: string }
  | { mode: "terminal"; shell: string; size: Size; command?: string };

// This entire value is pinned before approval. A placement can reserve a logical
// Computer ID without creating the physical machine until acquire.
export type Execution = Readonly<{
  key: string;
  computer: string;
  tree: string;
  revision: number;
  directory: string;
  environment: Environment;
  // Opaque scope of an optional brokered permission, pinned at approval.
  access?: string;
  profile: ComputeProfile;
  program: Readonly<Program>;
  // Only the shared Process authority sets these. Other consumers retain
  // exclusive attachment and the provider's original hard limit.
  shared?: true;
  limitMs?: number;
}>;

export type Lease = Readonly<{ id: string; computer: string }>;
export type ProcessHandle = Readonly<{ id: string; lease: Lease }>;
export type Exit = { kind: "exited"; code: number } | { kind: "cancelled" };
export type ProcessStatus = Readonly<{
  handle: ProcessHandle;
  exit: Exit | null;
  // Null until the final checkpoint. Nonzero exits and cancellations can produce edits.
  published: number | null;
  // The command stopped but a brokered mutation may have committed.
  unconfirmed?: true;
}>;
export type Output = Readonly<{
  stream: "stdout" | "stderr" | "terminal";
  bytes: Uint8Array;
}>;
export type Observation = Readonly<{
  output: readonly Output[];
  next: number;
  exit: Exit | null;
}>;

export interface ComputeProvider {
  inspect(computer: string): Promise<Computer | null>;
  acquire(execution: Execution): Promise<Lease>;
  // A provider can recheck a local, revocable permission around asynchronous
  // setup and immediately before launching. Never serialize this callback.
  prepare(lease: Lease, current?: () => boolean): Promise<void>;
  attach(lease: Lease): Promise<void>;
  spawn(lease: Lease, current?: () => boolean): Promise<ProcessHandle>;
  // After a lost reply, only reconcile. Missing proof means unknown.
  reconcile(key: string): Promise<ProcessStatus | null>;
  // Read from a provider cursor. Dropping a reader has no process side effects.
  observe(handle: ProcessHandle, cursor: number): Promise<Observation>;
  write(handle: ProcessHandle, bytes: Uint8Array): Promise<void>;
  resize(handle: ProcessHandle, size: Size): Promise<void>;
  // VT snapshot where a holder owns the terminal screen.
  screen?(handle: ProcessHandle): Promise<string>;
  /** Only a snapshot with the associated raw output offset is safe to resume. */
  snapshot?(handle: ProcessHandle): Promise<{ content: string; cursor: number }>;
  cancel(handle: ProcessHandle): Promise<void>;
  // May checkpoint a running process. After exit, retries return the same revision.
  checkpoint(handle: ProcessHandle): Promise<number>;
  detach(lease: Lease): Promise<void>;
  release(lease: Lease): Promise<void>;
}

// Only a provider that can prove it never started the process may signal refusal.
// Transport errors are ambiguous and must be reconciled by request key.
export class SpawnRefused extends Error {}
// Safe to surface to the caller. Never forward provider output or scripts.
export class EnvironmentUnavailable extends SpawnRefused {
  constructor() {
    super("Environment preparation failed");
  }
}

// A changed tree requires reconciliation, not another attempt at the same write.
export class PublicationConflict extends Error {}
