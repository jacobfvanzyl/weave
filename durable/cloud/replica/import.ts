// Validated import pages. No caller-selected bucket, grant, tree, URL or
// arbitrary copy-by-hash operation. Stage never changes the visible tree.
import { Buffer } from "node:buffer";
import { z } from "zod";
import { blockSize } from "../../compute/sprites/stream.ts";
import { hash, path, entry, publish, type Store } from "./store.ts";

export const importBase = z.strictObject({ revision: z.int().positive(), revisionId: hash });
const base = importBase;
const operation = z.string().regex(/^import-[0-9a-f]{64}$/);
const data = z.string().max(Math.ceil(blockSize / 3) * 4);
const token = z.string().min(1).max(8192);
const change = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("put"), path, executable: z.boolean(), data }),
  entry.extend({ kind: z.literal("parts"), parts: z.array(token).min(2).max(64) }),
  z.strictObject({ kind: z.literal("chmod"), path, executable: z.boolean() }),
]);
export const importRequest = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("manifest"), base, cursor: z.string().max(8192).nullable() }),
  z.strictObject({ kind: z.literal("part"), base, operation, path, index: z.int().min(0).max(63), data }),
  z.strictObject({
    kind: z.literal("stage"),
    base,
    operation,
    previous: token.nullable(),
    changes: z.array(change).min(1).max(128),
  }),
  z.strictObject({ kind: z.literal("publish"), operation, base, token }),
]);

export function decode(data: string) {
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
    | (Omit<Stage, "changes"> & { changes: (Stage["changes"][number] | Deletion)[] }),
) {
  switch (message.kind) {
    case "manifest":
      return store.manifest({ base: message.base, cursor: message.cursor, limit: 512 });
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
