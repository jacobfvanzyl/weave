// Body bytes stream straight into this Tree. The Dispatcher only receives
// a pathless, verified acknowledgement, never a body or a file identifier.
import { Buffer } from "node:buffer";
import { z } from "zod";
import { blockSize } from "../../compute/engine/sprites/stream.ts";
import { importBase, stageToken, parts, chmod, reuse, reusePart } from "./replica/import.ts";
import { entry, hash, path, same } from "./replica/store.ts";
import { frame, BadPage } from "./replica/wire.ts";
import { progress } from "./worktree-progress.ts";
import { projectId } from "./projects.ts";
import { verifyLease, uploadType, type Lease } from "./upload-lease.ts";

export const refused = (status: number) =>
  new Response(null, {
    status,
    headers: { "Cache-Control": "private, no-store" },
  });
const maximum = (2 << 20) + blockSize + 4;
const small = z.int().min(0).max(blockSize);
const changes = z.discriminatedUnion("kind", [
  entry.extend({ kind: z.literal("put"), size: small }),
  parts,
  chmod,
  reuse,
  z.strictObject({ kind: z.literal("delete"), path }),
]);
const scope = { base: importBase, operation: z.string().regex(/^sync-[a-f0-9]{64}$/) };
const request = z.union([
  z.strictObject({
    kind: z.literal("pack"),
    ...scope,
    index: z.int().min(0).max(127),
    changes: z.array(changes).min(1).max(512),
  }),
  z.strictObject({
    kind: z.literal("part"),
    ...scope,
    index: z.int().min(0).max(63),
    path,
    id: hash,
    size: small,
  }),
  reusePart,
  z.strictObject({
    kind: z.literal("stage"),
    ...scope,
    previous: stageToken.nullable(),
    changes: z.array(changes).min(1).max(128),
  }),
]);
const envelope = z.strictObject({ project: projectId, request, progress: progress.optional() });

export async function routeUpload(
  req: Request,
  secret: string,
  send: (lease: Lease, size: number, stream: ReadableStream<Uint8Array>) => Promise<Response>,
) {
  const h = req.headers;
  const size = Number(h.get("Content-Length"));
  if (
    req.method !== "POST" ||
    !req.body ||
    h.has("Origin") ||
    h.has("Upgrade") ||
    h.has("Content-Encoding") ||
    h.get("Content-Type") !== uploadType ||
    !Number.isSafeInteger(size) ||
    size < 5 ||
    size > maximum
  )
    return refused(404);
  try {
    const lease = verifyLease(req, secret);
    if (!lease) return refused(403);
    return await send(lease, size, req.body);
  } catch {
    return refused(503);
  }
}

export async function receive(stream: ReadableStream<Uint8Array>, size: number, lease: Lease) {
  if (!Number.isSafeInteger(size) || size < 5 || size > maximum) throw new BadPage();
  const bytes = new Uint8Array(size);
  let offset = 0;
  for await (const chunk of stream) {
    if (chunk.length > size - offset) throw new BadPage();
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  if (offset !== size) throw new BadPage();
  const { page, body } = decode(bytes);
  const { project, request: action, progress } = envelope.parse(page);
  if (project !== lease.project || !same(action.base, lease.base) || action.operation !== lease.operation)
    throw new BadPage();
  if ("changes" in action) {
    let paths = 0,
      total = 0;
    for (const item of action.changes) {
      if ((paths += Buffer.byteLength(item.path)) > 128 << 10) throw new BadPage();
      if ((item.kind === "put" || item.kind === "reuse") && (total += item.size) > blockSize)
        throw new BadPage();
    }
  }
  return {
    action: action.kind === "reusePart" ? { ...action, kind: "part" as const } : action,
    body,
    progress,
  };
}

function decode(bytes: Uint8Array) {
  try {
    return frame(bytes, 2 << 20);
  } catch {
    throw new BadPage();
  }
}

export function badFrame(error: unknown) {
  return error instanceof BadPage || error instanceof z.ZodError || error instanceof SyntaxError;
}
