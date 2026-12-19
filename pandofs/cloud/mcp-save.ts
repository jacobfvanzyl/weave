// PandoFS owns publication, history and the atomic base check. This small
// transport journal only connects bounded MCP requests to its staged writes.
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { TreeError } from "@pandofs/contracts/sdk";
import type { PrivateBase, PrivateChange, PrivateRepository } from "@pandofs/contracts/private";
import type { ComputeGrant } from "../../protocol/thread/v2.ts";
import type { Database } from "../../durable/compute/database.ts";
import { chunkSize, type FileMutation } from "../../durable/mcp/files.ts";
import { hash, leaf, utf8 } from "./mcp-query.ts";
import { allowed } from "./path.ts";

const block = 4 << 20;
type Write = Extract<FileMutation, { kind: "write" }>;
type Progress = {
  base: PrivateBase;
  next: number;
  parts: string[];
  token?: string;
  head?: PrivateBase;
};
type Check = () => Promise<void>;
function invalid(): never {
  throw new TreeError("invalid");
}
function conflict(): never {
  throw new TreeError("conflict");
}
function limited(): never {
  throw new TreeError("limit");
}

function data(a: Write) {
  if (!a.data.isWellFormed()) return invalid();
  const bytes = Buffer.from(a.data, a.encoding === "base64" ? "base64" : "utf8");
  if (a.encoding === "base64" && bytes.toString("base64") !== a.data) return invalid();
  if (bytes.length > chunkSize) return limited();
  if (a.upload) {
    const { offset, size } = a.upload;
    if (offset % chunkSize || offset >= size || bytes.length !== Math.min(chunkSize, size - offset))
      return invalid();
  }
  return bytes;
}

function intent(input: FileMutation) {
  if (input.kind !== "write" || !input.upload) return hash(input);
  const {
    data: _,
    upload: { offset: __, ...upload },
    ...fixed
  } = input;
  return hash([fixed, upload]);
}
function identity(g: ComputeGrant, key: string) {
  return "mcp-" + hash([g.id, g.tree, key]);
}
function journal(db: Database, operation: string) {
  db.exec(
    "CREATE TABLE IF NOT EXISTS mcp_writes (id TEXT PRIMARY KEY, intent TEXT NOT NULL, expires INTEGER NOT NULL, progress TEXT NOT NULL);" +
      "CREATE INDEX IF NOT EXISTS mcp_expires ON mcp_writes(expires);" +
      "CREATE TABLE IF NOT EXISTS mcp_chunks (id TEXT, position INTEGER, digest TEXT NOT NULL, data BLOB, PRIMARY KEY(id,position));" +
      "CREATE INDEX IF NOT EXISTS mcp_buffers ON mcp_chunks(id,position) WHERE data IS NOT NULL;",
  );
  // Only the current unfinished block needs payloads. Drop expired
  // transport state without touching a published or staged R2 object.
  const now = Date.now();
  db.prepare("DELETE FROM mcp_chunks WHERE id IN (SELECT id FROM mcp_writes WHERE expires<=?)").run(now);
  db.prepare("DELETE FROM mcp_writes WHERE expires<=?").run(now);
  const previous = db.prepare("SELECT intent,progress FROM mcp_writes WHERE id=?").get(operation);
  const progress: Progress | undefined = previous && JSON.parse(String(previous.progress));
  return {
    previous,
    progress,
    store(p: Progress) {
      db.prepare("UPDATE mcp_writes SET progress=? WHERE id=?").run(JSON.stringify(p), operation);
    },
  };
}
export async function receipt(repo: PrivateRepository, db: Database, g: ComputeGrant, key: string) {
  const operation = identity(g, key);
  const { progress: p, store } = journal(db, operation);
  if (!p) return { key, state: "unknown" };
  if (p.token && !p.head) {
    const head = await repo.proof({ base: p.base, operation, token: p.token });
    if (head) {
      p.head = head;
      store(p);
    }
  }
  if (p.head) return { key, state: "published", base: p.base, head: p.head };
  const current = await repo.head();
  const state = p.base.revisionId !== current.revisionId ? "conflict" : p.token ? "unconfirmed" : "uploading";
  return { key, state, base: p.base, next: p.next };
}

// Only a fully sealed selection can reach commit. A retry of the last
// chunk reuses its original token even if another save has since landed.
export async function save(
  repo: PrivateRepository,
  db: Database,
  g: ComputeGrant,
  a: FileMutation,
  check: Check,
) {
  const { path, key } = a;
  if (!allowed(path) || (a.kind === "rename" && !allowed(a.to))) throw new TreeError("forbidden");
  const base = a.base as PrivateBase;
  const operation = identity(g, key);
  const fingerprint = intent(a);
  const { previous, progress, store } = journal(db, operation);
  if (previous && previous.intent !== fingerprint) return conflict();
  const p: Progress = progress ?? { base, next: 0, parts: [] };
  const part = a.kind === "write" ? a.upload : undefined;
  const body = a.kind === "write" ? data(a) : undefined;
  const piece = part && hash([part.offset, a.kind === "write" && a.data]);
  const done = () => ({ kind: "saved", key, path: a.kind === "rename" ? a.to : path, base, head: p.head });
  const more = () => ({ kind: "uploading", key, path, base, next: p.next, chunkSize });
  if (part) {
    if (part.offset > p.next) return conflict();
    if (part.offset < p.next) {
      const row = db
        .prepare("SELECT digest FROM mcp_chunks WHERE id=? AND position=?")
        .get(operation, part.offset);
      if (row?.digest !== piece) return conflict();
      if (!p.token) return more();
      // Only the final chunk can retry an unconfirmed commit. Replaying a
      // prefix must not trigger publication via a non-publishing request.
      if (!p.head && part.offset + body!.length < part.size) return { kind: "unconfirmed", key, base };
    }
  }
  if (p.head) return done();
  if (!p.token) {
    const current = await repo.head();
    if (base.revision !== current.revision || base.revisionId !== current.revisionId) return conflict();
    const old = await leaf(repo, g.tree, base, path);
    const changes: PrivateChange[] = [];
    if (!old && a.kind !== "write") throw new TreeError("missing");
    if (a.kind === "write" && a.createOnly && old) return conflict();
    if (a.kind === "rename" && (await leaf(repo, g.tree, base, a.to))) return conflict();
    if (a.kind === "edit") {
      if (!a.oldText.isWellFormed() || !a.newText.isWellFormed()) return invalid();
      if (old!.size > block) return limited();
      const [file] = await repo.readFiles({ base, requests: [{ path, id: old!.id }] });
      const source = utf8(file.bytes);
      const i = source.indexOf(a.oldText);
      if (i < 0 || source.indexOf(a.oldText, i + 1) >= 0) return conflict();
      const bytes = Buffer.from(source.slice(0, i) + a.newText + source.slice(i + a.oldText.length));
      if (bytes.length > block) return limited();
      changes.push({ kind: "put", path, bytes, executable: old!.executable });
    } else if (a.kind === "rename" || a.kind === "remove") {
      changes.push({ kind: "delete", path });
      if (a.kind === "rename")
        changes.push({ kind: "copy", path: a.to, source: { base, path, id: old!.id } });
    } else {
      const executable = a.executable ?? old?.executable ?? false;
      if (!part) changes.push({ kind: "put", path, executable, bytes: body! });
      else {
        const end = part.offset + body!.length;
        const finishPart = end === part.size || end % block === 0;
        if (finishPart) {
          const start = part.offset - (part.offset % block);
          const rows = db
            .prepare(
              "SELECT data FROM mcp_chunks WHERE id=? AND position>=? AND data IS NOT NULL ORDER BY position",
            )
            .all(operation, start);
          const bytes = Buffer.concat([...rows.map((r) => r.data as Uint8Array), body!]);
          if (bytes.length !== end - start) throw Error("Incomplete block");
          if (part.size <= block) {
            if (createHash("sha256").update(bytes).digest("hex") !== part.sha256) return conflict();
            changes.push({ kind: "put", path, executable, bytes });
          } else {
            await check();
            const result = await repo.stagePart({ base, operation, path, index: p.parts.length, bytes });
            p.parts.push(result.part);
            if (end === part.size)
              changes.push({ kind: "parts", path, id: part.sha256, size: end, executable, parts: p.parts });
          }
        } else {
          // Bound abandoned buffers across all connections to this tree.
          const buffers = db.prepare("SELECT count(*) AS n FROM mcp_chunks WHERE data IS NOT NULL").get();
          if (Number(buffers!.n) >= (16 * block) / chunkSize) return limited();
        }
        p.next = end;
      }
    }
    if (changes.length) {
      await check();
      p.token = (await repo.stage({ base, operation, previous: null, changes })).token;
    }
    await check();
    const persist = () => {
      if (!previous)
        db.prepare("INSERT INTO mcp_writes VALUES(?,?,?,?)").run(
          operation,
          fingerprint,
          g.policy.expiresAt,
          JSON.stringify(p),
        );
      else store(p);
      if (part) {
        const sealed = !!p.token || p.next % block === 0;
        db.prepare("INSERT INTO mcp_chunks VALUES(?,?,?,?)").run(
          operation,
          part.offset,
          piece!,
          sealed ? null : body!,
        );
        if (sealed)
          db.prepare("UPDATE mcp_chunks SET data=NULL WHERE id=? AND data IS NOT NULL").run(operation);
      }
    };
    if (db.transactionSync) db.transactionSync(persist);
    else persist();
    if (!p.token) return more();
  }
  await check();
  const result = await repo.commit({ base, operation, token: p.token });
  if (result.kind === "conflict") return conflict();
  p.head = result.head;
  store(p);
  return done();
}
