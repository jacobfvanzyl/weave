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

// Both helpers run as the user inside an isolated, disposable Computer.
// A capture rejects non-regular, aliased or changing inputs. Local-only
// paths are omitted on the Computer before file contents cross the wire.
export const helper = String.raw`import os, sys, stat, json, base64, hashlib, unicodedata
def require(ok):
    if not ok: raise ValueError("invalid transfer")
def b64(b):
    return base64.b64encode(b).decode("ascii")
def decode(s):
    return base64.b64decode(s, validate=True)
def component(p,directory):
    key = unicodedata.normalize("NFD",p).casefold()
    require(p and p not in (".","..") and "/" not in p and "\\" not in p and len(p.encode())<=255)
    return not (key in rules["names"] or (directory and key in rules["directories"]) or key.startswith(tuple(rules["prefixes"])) or key.endswith(tuple(rules["suffixes"])))
def regular(s):
    require(stat.S_ISREG(s.st_mode) and s.st_nlink==1 and s.st_size<=262144)
    return (s.st_dev,s.st_ino,s.st_size,s.st_mode,s.st_ctime_ns,s.st_mtime_ns)
def scan(root):
    out = []
    count = size = 0
    def visit(d,prefix):
        nonlocal count, size
        prior = os.fstat(d).st_mtime_ns
        for part in sorted(os.listdir(d)):
            meta=os.stat(part,dir_fd=d,follow_symlinks=False)
            if not component(part,stat.S_ISDIR(meta.st_mode)): continue
            count += 1
            path = prefix+part
            require(len(path.encode())<=512 and count<=128 and path.count("/")<64)
            if stat.S_ISDIR(meta.st_mode):
                child=os.open(part,os.O_DIRECTORY|os.O_NOFOLLOW|os.O_RDONLY,dir_fd=d)
                try: visit(child,path+"/")
                finally: os.close(child)
                continue
            signature=regular(meta)
            size+=meta.st_size
            require(len(out)<64 and size<=1048576)
            fd=os.open(part,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=d)
            with os.fdopen(fd,"rb") as f:
                require(regular(os.fstat(fd))==signature)
                data=f.read(262145)
                require(len(data)==meta.st_size and regular(os.fstat(fd))==signature)
            out.append([path,b64(data),bool(meta.st_mode & 0o111)])
        require(prior==os.fstat(d).st_mtime_ns)
    d=os.open(root,os.O_DIRECTORY|os.O_NOFOLLOW|os.O_RDONLY)
    try: visit(d,"")
    finally: os.close(d)
    return sorted(out)
def transfer(root, ruleset, contents):
    global rules
    rules = ruleset
    if contents is not None:
        os.mkdir(root,0o700)
        for path,data,executable in contents:
            require(all(component(p,i<path.count("/")) for i,p in enumerate(path.split("/"))))
            name=os.path.join(root,path)
            os.makedirs(os.path.dirname(name),exist_ok=True)
            with open(name,"xb") as f:
                f.write(decode(data))
                os.fchmod(f.fileno(),0o700 if executable else 0o600)
        require(scan(root)==sorted(contents))
        print("weave-installed")
    else:
        first=scan(root)
        require(first==scan(root))
        print(json.dumps(first,ensure_ascii=False,separators=(",",":")))
`;
export function script(path: string, files?: File[]) {
  if (!rootPattern.test(path)) throw Error("Invalid replica");
  const data = Buffer.from(
    JSON.stringify([
      path,
      rules,
      files?.map((f) => [f.path, Buffer.from(f.bytes).toString("base64"), f.executable]) ?? null,
    ]),
  );
  const end = "transfer(*json.loads(decode('" + data.toString("base64") + "')))";
  return "umask 077\nexec /usr/bin/python3 -IS - <<'WEAVE_COPY'\n" + helper + end + "\nWEAVE_COPY\n";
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
