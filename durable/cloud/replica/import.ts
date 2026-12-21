// Validated import pages. No caller-selected bucket, grant, tree, URL or
// arbitrary copy-by-hash operation. Stage never changes the visible tree.
import { Buffer } from "node:buffer";
import { z } from "zod";
import { blockSize } from "../../../compute/engine/sprites/stream.ts";
import { hash, path, entry, publish, type Store, type Reuse } from "./store.ts";

export const importBase = z.strictObject({ revision: z.int().positive(), revisionId: hash });
const base = importBase;
const operation = z.string().regex(/^import-[0-9a-f]{64}$/);
const data = z.union([
  z.string().max(Math.ceil(blockSize / 3) * 4),
  z.instanceof(Uint8Array).refine((b) => b.byteLength <= blockSize),
]);
export const stageToken = z.string().min(1).max(8192);
export const reuse = entry.extend({
  kind: z.literal("reuse"),
  sourcePath: path,
  size: z.int().min(0).max(blockSize),
});
export const reusePart = z
  .strictObject({
    kind: z.literal("reusePart"),
    path,
    base,
    operation: z.string().regex(/^sync-[0-9a-f]{64}$/),
    sourcePath: path,
    id: hash,
    index: z.int().min(0).max(63),
    size: z
      .int()
      .gt(blockSize)
      .max(256 << 20),
  })
  .refine((r) => r.index * blockSize < r.size);
export const parts = entry.extend({ kind: z.literal("parts"), parts: z.array(stageToken).min(2).max(64) });
export const chmod = z.strictObject({ kind: z.literal("chmod"), path, executable: z.boolean() });
const change = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("put"), path, executable: z.boolean(), data }),
  parts,
  chmod,
]);
export const importRequest = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("manifest"), base, cursor: z.string().max(8192).nullable() }),
  z.strictObject({ kind: z.literal("part"), base, operation, path, index: z.int().min(0).max(63), data }),
  z.strictObject({
    kind: z.literal("stage"),
    base,
    operation,
    previous: stageToken.nullable(),
    changes: z.array(change).min(1).max(128),
  }),
  z.strictObject({ kind: z.literal("publish"), operation, base, token: stageToken }),
]);

export function decode(data: string | Uint8Array) {
  if (typeof data !== "string") return data;
  const bytes = Buffer.from(data, "base64");
  if (bytes.length > blockSize || bytes.toString("base64") !== data) throw Error("Invalid import bytes");
  return bytes;
}

export function importPage(store: Store, raw: unknown) {
  return applyPage(store, importRequest.parse(raw));
}

type ImportRequest = z.infer<typeof importRequest>;
type Stage = Extract<ImportRequest, { kind: "stage" }>;
type Deletion = { kind: "delete"; path: string };
export type PageStore = Pick<Store, "manifest" | "stagePart" | "stage" | "commit" | "proof">;
export function applyPage(
  store: PageStore,
  message:
    | Exclude<ImportRequest, Stage>
    | z.infer<typeof reusePart>
    | (Omit<Stage, "changes"> & { changes: (Stage["changes"][number] | Deletion | Reuse)[] }),
) {
  switch (message.kind) {
    case "manifest":
      return store.manifest({ base: message.base, cursor: message.cursor, limit: 512 });
    case "reusePart": {
      const { base, operation, path, index, sourcePath, id, size } = message;
      return store.stagePart({ base, operation, path, index, sourcePath, id, size });
    }
    case "part": {
      const { base, operation, path, index, data } = message;
      return store.stagePart({ base, operation, path, index, bytes: decode(data) });
    }
    case "stage": {
      const { base, operation, previous, changes } = message;
      let total = 0;
      return store.stage({
        base,
        operation,
        previous,
        changes: changes.map((c) => {
          if (c.kind === "reuse" && (total += c.size) > blockSize) throw Error("Import page too large");
          if (c.kind !== "put") return c;
          const bytes = decode(c.data);
          if ((total += bytes.length) > blockSize) throw Error("Import page too large");
          return { kind: c.kind, path: c.path, executable: c.executable, bytes };
        }),
      });
    }
    case "publish":
      return publish(store, { operation: message.operation, base: message.base, token: message.token });
  }
}
