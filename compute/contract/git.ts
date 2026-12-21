import type { Readable, Writable } from "node:stream";

export type Pack = "upload-pack" | "receive-pack";

// The broker authenticates to the single repository named in the Grant.
// A peer carries Git protocol bytes only. Headers, stderr, credentials and
// remote URLs with userinfo have no path back to the command.
export type GitPeer = {
  input: Writable;
  output: Readable;
  // Resolve after a complete response. Reject if the outcome is unknown.
  acknowledged: Promise<void>;
  close(): void;
};
export interface GitAccess {
  readonly caller: string;
  readonly reference: string;
  readonly tree: string;
  readonly computer: string;
  readonly repository: string;
  readonly description: string;
  active(): boolean;
  open(pack: Pack, signal: AbortSignal): Promise<GitPeer>;
}
