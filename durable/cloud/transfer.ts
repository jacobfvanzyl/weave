// Bounded snapshot transfer. Computers can edit ordinary files. They get
// neither a PandoFS service credential nor an R2 locator. All paths and bytes
// cross the shell as base64 data, never interpolated shell syntax.
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { PublicationConflict } from "../../compute/contract/index.ts";
import type { Database } from "../../compute/engine/database.ts";
import type { Transfer } from "../../compute/engine/sprites/runtime.ts";
import { sample, type Base, type Copies, type File } from "./checkout.ts";
import { allowed } from "../../pandofs/cloud/path.ts";
import rules from "../../pandofs/paths.json" with { type: "json" };
import { initializeReplica } from "./replica/transfer.ts";

const rootPattern = /^\/var\/tmp\/weave-work-[a-f0-9-]{36}$/;
const maximum = 1572864;
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

// Only the production bundle supplies this static Linux executable. Fresh
// single-use Sprites have no owner-installed tools. Deliver code through
// private stdin, separate from data. Never reuse a command-owned file.
declare const WEAVE_COPY_GZIP: string;
function copyProgram() {
  if (typeof WEAVE_COPY_GZIP === "undefined") return "exec /usr/local/libexec/weave-runtime copy";
  return [
    "set -o pipefail",
    "tool=$(/usr/bin/mktemp /var/tmp/weave-copy.XXXXXXXXXX)",
    "trap '/bin/rm -f -- \"$tool\"' EXIT",
    "/usr/bin/base64 -d <<'WEAVE_TOOL' | /usr/bin/gzip -dc >\"$tool\"",
    WEAVE_COPY_GZIP,
    "WEAVE_TOOL",
    '/bin/chmod 700 "$tool"',
    '"$tool" copy',
  ].join("\n");
}

export function script(path: string, files?: File[]) {
  if (!rootPattern.test(path)) throw Error("Invalid replica");
  const data = Buffer.from(
    JSON.stringify([
      path,
      rules,
      files?.map((f) => [f.path, Buffer.from(f.bytes).toString("base64"), f.executable]) ?? null,
    ]),
  );
  return (
    "set -eu\numask 077\ncd /var/tmp\n" +
    copyProgram() +
    " <<'WEAVE_COPY'\n" +
    data.toString("base64") +
    "\nWEAVE_COPY\n"
  );
}

export function validateCopy(files: File[]) {
  let total = 0;
  const paths = new Set<string>();
  if (files.length > 64) throw Error("Large Working Tree");
  for (const { path, bytes, executable } of files) {
    if (
      !allowed(path) ||
      !(bytes instanceof Uint8Array) ||
      typeof executable !== "boolean" ||
      bytes.length > 262144 ||
      (total += bytes.length) > 1048576
    )
      throw Error("Unsupported Working Tree entry");
    const parts = path.split("/");
    for (let i = 1; i <= parts.length; i++) paths.add(parts.slice(0, i).join("/"));
    if (paths.size > 128) throw Error("Large Working Tree");
  }
}
export function parse(bytes: Buffer): File[] {
  if (bytes.length > maximum) throw Error("Transfer exceeded limit");
  const values: unknown = JSON.parse(
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
  );
  if (!Array.isArray(values) || values.length > 64) throw Error("Invalid file list");
  return values.map((item) => {
    if (!Array.isArray(item) || item.length !== 3) throw Error("Invalid entry");
    const [path, encoded, executable] = item;
    if (typeof path !== "string" || typeof encoded !== "string" || typeof executable !== "boolean")
      throw Error("Invalid entry");
    const bytes = Buffer.from(encoded, "base64");
    if (bytes.toString("base64") !== encoded) throw Error("Invalid bytes");
    return { path, bytes: new Uint8Array(bytes), executable };
  });
}

// A single failed scan can cost a cold boot. Count before starting it,
// including across Worker restarts. Once bytes are staged, retries never
// open the Computer again. Re-arming a scan needs an owner confirmation.
export function blockedCapture(db: Database) {
  return db
    .prepare(
      `SELECT c.ticket,c.operation FROM collections c JOIN staged s ON s.path=c.path
    WHERE c.remaining=0 AND s.published IS NULL AND s.data IS NULL
      AND NOT EXISTS(SELECT 1 FROM replica_runs WHERE lease=s.path AND sealed=1)`,
    )
    .get();
}

export function initializeTransfers(db: Database, managed: boolean) {
  db.exec(`CREATE TABLE IF NOT EXISTS staged(
    path TEXT PRIMARY KEY, position INTEGER NOT NULL, base TEXT NOT NULL,
    operation TEXT UNIQUE, digest TEXT, data BLOB, published INTEGER)`);
  if (managed) initializeReplica(db);
  if (managed)
    db.exec(`CREATE TABLE IF NOT EXISTS collections(
     path TEXT PRIMARY KEY, operation TEXT UNIQUE NOT NULL, remaining INTEGER NOT NULL, ticket TEXT UNIQUE NOT NULL)`);
}

export function transfer(db: Database, copies: Copies, target: string = sample): Transfer {
  const managed = target !== sample;
  initializeTransfers(db, managed);
  return {
    async revision(tree) {
      if (tree !== target) throw Error("Unknown tree");
      return (await copies.current()).revision;
    },
    async install(directory, at, send) {
      const base = await copies.current();
      if (base.revision !== at) throw new PublicationConflict();
      const copy = await copies.checkout(base);
      if (copy.revision !== base.revision || copy.revisionId !== base.revisionId)
        throw new PublicationConflict();
      validateCopy(copy.files);
      const proof = await send(script(directory, copy.files), 64);
      if (proof.toString() !== "weave-installed\n") throw Error("Unconfirmed materialization");
      db.prepare("INSERT INTO staged(path,position,base) VALUES(?,?,?)").run(directory, at, base.revisionId);
    },
    async capture(directory, at, id, send) {
      const row = db.prepare("SELECT * FROM staged WHERE path=?").get(directory);
      const operation = (target === sample ? "copy-" : "computer-") + id;
      if (!row || row.position !== at || (row.operation && row.operation !== operation))
        throw new PublicationConflict();
      if (row.published) return Number(row.published);
      const base: Base = { revision: at, revisionId: String(row.base) };
      let bytes: Buffer;
      if (row.data instanceof Uint8Array) bytes = Buffer.from(row.data);
      else {
        if (managed) {
          db.prepare(
            "INSERT OR IGNORE INTO collections(path,operation,remaining,ticket) VALUES(?,?,2,?)",
          ).run(directory, operation, crypto.randomUUID());
          const claimed = db
            .prepare(
              `UPDATE collections SET remaining=remaining-1
            WHERE path=? AND operation=? AND remaining>0`,
            )
            .run(directory, operation);
          if (Number(claimed.changes) !== 1) throw new PublicationConflict();
        }
        try {
          bytes = await send(script(directory), maximum);
        } catch (error) {
          if (managed && blockedCapture(db)?.operation === operation) throw new PublicationConflict();
          throw error;
        }
      }
      const digest = sha(bytes);
      if (row.data && row.digest !== digest) throw new PublicationConflict();
      if (!row.data)
        db.prepare("UPDATE staged SET operation=?,digest=?,data=? WHERE path=?").run(
          operation,
          digest,
          bytes,
          directory,
        );
      let files: File[];
      try {
        files = parse(bytes);
        validateCopy(files);
      } catch {
        throw new PublicationConflict();
      }
      // After a lost reply only replay these exact bytes with the same ID.
      const result = await copies.publish({ operation, base, files });
      if (result.kind !== "published") throw new PublicationConflict();
      db.prepare("UPDATE staged SET published=?,data=NULL WHERE path=?").run(result.head.revision, directory);
      return result.head.revision;
    },
  };
}
