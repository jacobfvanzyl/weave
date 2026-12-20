// The Dispatcher admits one private worktree per link and helper identity.
// A transfer is a short-lived file operation, never a second MCP session.
import { z } from "zod";
import type { CloudProject } from "../../protocol/thread/v2.ts";
import type { Sql } from "../native/types.ts";
import { publication, type Publisher, type Permit } from "../mcp/worktree.ts";
import { importRequest, applyPage, type PageStore } from "./replica/import.ts";
import { sha, type Store } from "./replica/store.ts";
import { projectId, type projects } from "./projects.ts";
import { transferPost, proof, syncRequest } from "./project-files.ts";

export const worktreeRoute = "/mcp/worktree";
const open = z.strictObject({ kind: z.literal("open"), project: projectId.nullable() });
const transfer = z.strictObject({
  project: projectId,
  request: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("head") }),
    importRequest.options[0],
    proof,
    ...syncRequest.options,
  ]),
});
const lifetime = 15 * 60_000;
const headers = { "Cache-Control": "private, no-store" };
const refused = (status: number) => new Response(null, { status, headers });
const reply = (value: unknown) => Response.json({ value }, { headers });

type Port = {
  allowed(who: Permit): Promise<boolean>;
  initialize(project: CloudProject): Promise<void>;
  store(tree: string, who: Permit): PageStore & Pick<Store, "current">;
};

export function worktrees(sql: Sql, registry: ReturnType<typeof projects>, port: Port) {
  sql(
    "CREATE TABLE IF NOT EXISTS worktree_requests (request TEXT PRIMARY KEY, owner TEXT NOT NULL, version INTEGER NOT NULL, label TEXT NOT NULL, expires INTEGER NOT NULL, base TEXT)",
  );
  async function authorize(who: Publisher, raw: unknown) {
    const { request, name } = publication.parse(raw);
    const expiresAt = Date.now() + lifetime;
    if (!(await port.allowed({ ...who, expiresAt }))) throw Error("Forbidden");
    sql("DELETE FROM worktree_requests WHERE expires<=?", Date.now());
    const [prior] = sql("SELECT * FROM worktree_requests WHERE request=?", request);
    if (prior) {
      if (prior.owner !== who.id || prior.version !== who.version) throw Error("Forbidden");
      sql("UPDATE worktree_requests SET expires=? WHERE request=?", expiresAt, request);
    } else {
      sql(
        "INSERT INTO worktree_requests(request,owner,version,label,expires) VALUES(?,?,?,?,?)",
        request,
        who.id,
        who.version,
        name ?? "Worktree",
        expiresAt,
      );
    }
    return {
      kind: "authorized",
      request,
      expiresAt,
      next:
        "Run `weave projects publish . --request " +
        request +
        "` in the original checkout. Use the returned tree and revision in weave_exec. For an interrupted upload, reuse this request.",
    };
  }

  async function handle(req: Request) {
    if (!transferPost(req, "WeaveWorktree")) return refused(404);
    const auth = req.headers.get("Authorization")!.slice("WeaveWorktree ".length);
    if (!/^[0-9a-f]{64}\.[0-9a-f]{64}$/.test(auth)) return refused(403);
    const request = sha(new URL(req.url).origin + " " + auth);
    const [row] = sql("SELECT * FROM worktree_requests WHERE request=? AND expires>?", request, Date.now());
    if (!row) return refused(403);
    const who: Permit = {
      id: String(row.owner),
      version: Number(row.version),
      expiresAt: Number(row.expires),
    };
    // A fresh nonce authorizes each capture. The stable half stays out of
    // tool results, project names, database records and request URLs.
    const identity = sha(who.id + " " + auth.slice(0, 64));
    try {
      const body = await req.arrayBuffer();
      if (body.byteLength !== Number(req.headers.get("Content-Length"))) return refused(400);
      const input: unknown = JSON.parse(
        new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body),
      );
      if (!(await port.allowed(who))) return refused(403);
      const opening = open.safeParse(input);
      const page = opening.success ? null : transfer.parse(input);
      const expected = page?.project ?? opening.data?.project;
      const project = await registry.worktree(
        identity,
        String(row.label),
        expected === null,
        port.initialize,
      );
      if (!project || (expected !== null && project.id !== expected)) return refused(403);
      const store = port.store(project.id, who);
      if (!(await port.allowed(who))) return refused(403);
      let value: unknown;
      if (!page) {
        const base = await store.current();
        sql("UPDATE worktree_requests SET base=? WHERE request=? AND base IS NULL", base.revisionId, request);
        value = { project: project.id, base };
      } else {
        const action = page.request;
        if (!row.base || ("operation" in action && action.operation !== "sync-" + request))
          return refused(403);
        // After a lost acknowledgement the caller can prove the old
        // publication even if a newer head exists when it reauthorizes.
        if (action.kind === "proof") {
          const { base, operation, token } = action;
          value = await store.proof({ base, operation, token });
        } else if (action.kind === "head") {
          value = await store.current();
        } else {
          if (row.base !== action.base.revisionId) return refused(409);
          value = await applyPage(store, action);
        }
      }
      if (!(await port.allowed(who))) return refused(403);
      return reply(value);
    } catch (e) {
      return refused(e instanceof z.ZodError || e instanceof SyntaxError ? 400 : 503);
    }
  }
  return { authorize, handle };
}
