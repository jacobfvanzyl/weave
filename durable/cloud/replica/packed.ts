// A bounded immutable transfer. Each RPC has its own authenticated scope.
// Only the existing commit + proof path may make a sealed selection visible.
import { Buffer } from "node:buffer";
import { z } from "zod";
import { blockSize } from "../../../compute/engine/sprites/stream.ts";
import type { Base } from "../checkout.ts";
import { hash, path, type Block, type Range, type Change } from "./store.ts";
import { decode, importBase, importRequest, reuse } from "./import.ts";

type Scope = { base: Base; operation: string };
type PackChange = Exclude<Change, { kind: "copy" }>;
export type PackedStore = {
  stagePack(input: Scope & { index: number; changes: PackChange[] }): Promise<{ pack: string }>;
  probePack(input: Scope & { index: number; digest: string }): Promise<{ pack: string | null }>;
  sealPacks(input: Scope & { packs: string[] }): Promise<{ token: string; root: string }>;
  readPack(input: { base: Base; requests: Range[] }): Promise<Block[]>;
};

const base = importBase;
const operation = z.string().regex(/^sync-[0-9a-f]{64}$/);
const index = z.int().min(0).max(127);
const change = z.union([
  importRequest.options[2].shape.changes.element,
  reuse,
  z.strictObject({ kind: z.literal("delete"), path }),
]);
const withinPaths = (items: { path: string }[]) =>
  items.reduce((n, item) => n + Buffer.byteLength(item.path), 0) <= 128 << 10;

export const packedWrites = [
  z.strictObject({
    kind: z.literal("pack"),
    base,
    operation,
    index,
    changes: z.array(change).min(1).max(512).refine(withinPaths),
  }),
  z.strictObject({ kind: z.literal("probePack"), base, operation, index, digest: hash }),
  z.strictObject({ kind: z.literal("seal"), base, operation, packs: z.array(hash).min(1).max(128) }),
] as const;
type PackedWrite = z.infer<(typeof packedWrites)[number]>;
export const range = z.strictObject({
  path,
  id: hash,
  offset: z
    .int()
    .min(0)
    .max(256 << 20),
  length: z.int().min(0).max(blockSize),
});
export function ranges(limit: number) {
  return z
    .array(range)
    .min(1)
    .max(limit)
    .refine((items) => items.reduce((sum, r) => sum + r.length, 0) <= blockSize);
}
export const packedRead = z.strictObject({
  kind: z.literal("readPack"),
  base,
  requests: ranges(512).refine(withinPaths),
});

export function applyPacked(store: Partial<PackedStore>, message: PackedWrite) {
  const { base, operation } = message;
  switch (message.kind) {
    case "pack": {
      if (!store.stagePack) throw Error("Packed upload unavailable");
      let size = 0;
      const changes = message.changes.map((c) => {
        if (c.kind === "reuse" && (size += c.size) > blockSize) throw Error("Pack too large");
        if (c.kind !== "put") return c;
        const bytes = decode(c.data);
        if ((size += bytes.length) > blockSize) throw Error("Pack too large");
        return { kind: c.kind, path: c.path, executable: c.executable, bytes };
      });
      return store.stagePack({ base, operation, index: message.index, changes });
    }
    case "probePack":
      if (!store.probePack) throw Error("Packed recovery unavailable");
      return store.probePack({ base, operation, index: message.index, digest: message.digest });
    case "seal":
      if (!store.sealPacks) throw Error("Packed seal unavailable");
      return store.sealPacks({ base, operation, packs: message.packs });
  }
}
