// Only the native pairing can submit exact, signed transfer pages.
// Each request selects an admitted Project, never a namespace or bucket.
import { z } from "zod";
import { Buffer } from "node:buffer";
import type { Devices } from "./devices.ts";
import { projectId } from "./projects.ts";
import { sha, hash, path, type Store } from "./replica/store.ts";
import { importRequest, applyPage, importBase } from "./replica/import.ts";
import { packedRead, packedWrites, applyPacked, ranges, type PackedStore } from "./replica/packed.ts";
export const projectRoute = "/project/files";
const limit = 6 * 1024 * 1024;

// Browsing is scoped to this paired adapter. Compute can only read its
// approved manifest and file ranges.
export type ProjectStore = Store &
  Partial<PackedStore> & {
    browsePage(input: {
      base: z.infer<typeof importBase>;
      path: string;
      cursor: string | null;
    }): Promise<unknown>;
  };

const paired = z.strictObject({ project: projectId, request: z.unknown() });
const invalid = (status: number) =>
  new Response(null, { status, headers: { "Cache-Control": "private, no-store" } });
export function isProjectPost(request: Request) {
  return transferPost(request, "WeaveProject");
}

export function transferPost(request: Request, scheme: "WeaveProject" | "WeaveWorktree" | "WeaveRun") {
  const h = request.headers;
  const n = Number(h.get("Content-Length"));
  return (
    request.method === "POST" &&
    !h.has("Origin") &&
    !h.has("Upgrade") &&
    !h.has("Content-Encoding") &&
    h.get("Content-Type") === "application/json" &&
    h.get("Authorization")?.startsWith(scheme + " ") &&
    Number.isSafeInteger(n) &&
    n > 0 &&
    n <= limit
  );
}

export async function projectRequest(
  request: Request,
  devices: Devices,
  resolve: (id: string) => ProjectStore,
) {
  const digest = hash.safeParse(request.headers.get("X-Weave-Content"));
  if (!isProjectPost(request) || !digest.success) return invalid(404);
  let active: () => boolean;
  try {
    active = await devices.claimProject(
      request.headers.get("Authorization")!,
      ["POST", request.url, digest.data].join(" "),
    );
  } catch {
    return invalid(403);
  }
  try {
    const body = new Uint8Array(await request.arrayBuffer());
    if (body.byteLength !== Number(request.headers.get("Content-Length")) || sha(body) !== digest.data)
      return invalid(400);
    const input = paired.parse(
      JSON.parse(new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(body)),
    );
    if (!active()) return invalid(403);
    const store = resolve(input.project);
    const value = await filePage(store, input.request);
    if (!active()) return invalid(403);
    // DO RPC values can be disposable proxies. Only return public JSON.
    return Response.json({ value }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return invalid(error instanceof z.ZodError ? 400 : 503);
  }
}

const selection = z.strictObject({ kind: z.literal("head") });
const base = importBase;
const browse = z.strictObject({
  kind: z.literal("browsePage"),
  base,
  path: z.union([z.literal(""), path]),
  cursor: z.string().min(1).max(8192).nullable(),
});
export const proof = z.strictObject({
  kind: z.literal("proof"),
  base,
  operation: z.string().regex(/^(?:sync|import)-[a-f0-9]{64}$/),
  token: z.string().min(1).max(8192),
});
const reads = z.strictObject({
  kind: z.literal("readFiles"),
  base,
  requests: ranges(64),
});
const sync = z.string().regex(/^sync-[0-9a-f]{64}$/);
const [, part, stage, commit] = importRequest.options;
export const syncRequest = z.discriminatedUnion("kind", [
  part.extend({ operation: sync }),
  stage.extend({
    operation: sync,
    changes: z
      .array(z.union([stage.shape.changes.element, z.strictObject({ kind: z.literal("delete"), path })]))
      .min(1)
      .max(128),
  }),
  commit.extend({ operation: sync }),
  ...packedWrites,
]);

// A worktree run admits only sync operations. Never accept paired imports.
export async function filePage(store: ProjectStore, raw: unknown, syncOnly = false) {
  const kind = (raw as { kind?: unknown })?.kind;
  if (kind === "head") {
    selection.parse(raw);
    return store.current();
  }
  if (kind === "browsePage") {
    const { base, path, cursor } = browse.parse(raw);
    return store.browsePage({ base, path, cursor });
  }
  if (kind === "proof") {
    const { base, operation, token } = proof.parse(raw);
    if (syncOnly && !operation.startsWith("sync-")) throw Error("Not a sync operation");
    return store.proof({ base, operation, token });
  }
  if (kind === "readFiles" || kind === "readPack") {
    const { base, requests } = (kind === "readPack" ? packedRead : reads).parse(raw);
    const blocks =
      kind === "readPack"
        ? await store.readPack!({ base, requests })
        : await store.readFiles({ base, requests });
    return blocks.map(({ bytes, ...file }) => ({ ...file, data: Buffer.from(bytes).toString("base64") }));
  }
  const request =
    (syncOnly && kind !== "manifest") ||
    (typeof (raw as { operation?: unknown })?.operation === "string" &&
      (raw as { operation: string }).operation.startsWith("sync-"))
      ? syncRequest.parse(raw)
      : importRequest.parse(raw);
  if (request.kind === "pack" || request.kind === "probePack" || request.kind === "seal")
    return applyPacked(store, request);
  return applyPage(store, request);
}
