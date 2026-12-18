// Bounded, link-free file transfer. Never pass a storage locator,
// bearer credential or the authority's private database to a Computer.
export const sample = "sample";
export const profile = "synthetic-r2-unencrypted-v1";
export type File = { path: string; bytes: Uint8Array; executable: boolean };
export type Checkout = { revision: number; revisionId: string; files: File[] };
export type Base = Omit<Checkout, "files">;
export type Publication = { operation: string; base: Base; files: File[] };
export type Outcome = { kind: "published"; head: Base } | { kind: "conflict" };
export interface Copies {
  current(): Promise<Base>;
  // A larger repository may be usable directly but too big to transfer.
  // This check is for new work only. Never block publication or recovery.
  forLaunch(): Promise<Base | null>;
  checkout(base: Base): Promise<Checkout>;
  publish(proposal: Publication): Promise<Outcome>;
}
export function development(url: string, mode?: string) {
  return mode === profile && /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(url);
}
