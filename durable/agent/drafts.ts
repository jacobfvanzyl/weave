import { randomUUID } from "node:crypto";
import { chmodSync, constants, lstatSync, mkdirSync } from "node:fs";
import { open } from "node:fs/promises";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { chunkSize, type PickedFile } from "./client.ts";
import type { Draft, DraftStore } from "./session.ts";

function detectType(data: Buffer) {
  const header = data.subarray(0, 12).toString("hex");
  const brand = data.toString("ascii", 4, 12);
  if (header.startsWith("89504e470d0a1a0a")) return "image/png";
  if (header.startsWith("ffd8ff")) return "image/jpeg";
  if (header.startsWith("47494638")) return "image/gif";
  if (header.startsWith("52494646") && brand.endsWith("WEBP")) return "image/webp";
  if (/^ftyp(heic|heix|hevc|hevx)/.test(brand)) return "image/heic";
  if (/^ftyp(mif1|msf1)/.test(brand)) return "image/heif";
  if (/^ftyp(avi[fs])/.test(brand)) return "image/avif";
  if (header.startsWith("49492a00") || header.startsWith("4d4d002a")) return "image/tiff";
  if (header.startsWith("255044462d")) return "application/pdf";
  if (header.startsWith("504b0304")) return "application/zip";
  if (header.startsWith("1f8b")) return "application/gzip";
  return "application/octet-stream";
}

// The route is deliberately absent from the key. Two views can read the
// same draft, but neither can submit or erase a newer draft in the other.
export function localDrafts(directory: string, owner: string, thread: string): DraftStore {
  if (!owner || !thread) throw Error("Missing draft identity");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, "drafts.sqlite");
  const dir = lstatSync(directory);
  const previous = lstatSync(file, { throwIfNoEntry: false });
  const uid = process.getuid?.();
  if (
    !dir.isDirectory() ||
    dir.uid !== uid ||
    dir.mode & 0o077 ||
    (previous &&
      (!previous.isFile() || previous.uid !== uid || previous.nlink !== 1 || previous.mode & 0o077))
  )
    throw Error("Expected private, owner-only local draft storage");
  const db = new DatabaseSync(file);
  chmodSync(file, 0o600);
  db.exec(`PRAGMA busy_timeout=1000; PRAGMA secure_delete=ON;
    CREATE TABLE IF NOT EXISTS drafts(
      owner TEXT, thread TEXT, version INTEGER NOT NULL, draft TEXT, PRIMARY KEY(owner, thread)
    )`);
  db.exec(
    "CREATE TABLE IF NOT EXISTS draft_parts(owner TEXT,thread TEXT,token TEXT,offset INTEGER,data TEXT,PRIMARY KEY(owner,thread,token,offset))",
  );
  const pending = new Set<string>();
  const discard = (token: string) => {
    pending.delete(token);
    db.prepare("DELETE FROM draft_parts WHERE owner=? AND thread=? AND token=?").run(owner, thread, token);
  };
  let version = 0;
  let previousFiles: PickedFile[] = [];
  return {
    // Never reopen the source when sending, even after a viewer restart.
    async stage(path, signal, progress) {
      const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const token = randomUUID();
      pending.add(token);
      try {
        const name = basename(path);
        const info = await handle.stat();
        if (!info.isFile() || name.length > 255 || /[\\\p{Cc}\p{Bidi_Control}]/u.test(name)) throw Error();
        if (!info.size) {
          pending.delete(token);
          return { name, mediaType: "text/plain", data: "" };
        }
        const buf = Buffer.alloc((3 * chunkSize) / 4);
        const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
        let text = true,
          mediaType = "",
          single = "";
        const insert = db.prepare("INSERT INTO draft_parts VALUES(?,?,?,?,?)");
        for (let offset = 0; offset < info.size; ) {
          signal.throwIfAborted();
          const length = Math.min(buf.length, info.size - offset);
          const { bytesRead } = await handle.read(buf, 0, length, offset);
          signal.throwIfAborted();
          if (bytesRead !== length) throw Error("Source changed");
          const part = buf.subarray(0, length);
          if (!offset) mediaType = detectType(part);
          if (text)
            try {
              if (decoder.decode(part, { stream: offset + length < info.size }).includes("\0")) text = false;
            } catch {
              text = false;
            }
          const data = part.toString("base64");
          if (info.size <= buf.length) single = data;
          else insert.run(owner, thread, token, (offset / 3) * 4, data);
          offset += length;
          progress(offset, info.size);
        }
        const after = await handle.stat();
        if (info.size !== after.size || info.ctimeMs !== after.ctimeMs) throw Error("Source changed");
        if (text && mediaType === "application/octet-stream") mediaType = "text/plain";
        if (single) pending.delete(token);
        return single
          ? { name, mediaType, data: single }
          : { name, mediaType, token, size: 4 * Math.ceil(info.size / 3) };
      } catch (err) {
        if (db.isOpen) discard(token);
        throw err;
      } finally {
        await handle.close();
      }
    },
    part(token, offset) {
      const data = db
        .prepare("SELECT data FROM draft_parts WHERE owner=? AND thread=? AND token=? AND offset=?")
        .get(owner, thread, token, offset)?.data;
      if (typeof data !== "string") throw Error("File snapshot missing");
      return data;
    },
    discard,
    read() {
      const row = db
        .prepare("SELECT version,draft FROM drafts WHERE owner=? AND thread=?")
        .get(owner, thread);
      version = Number(row?.version ?? 0);
      const draft = row?.draft ? (JSON.parse(String(row.draft)) as Draft) : {};
      previousFiles = draft.files ?? (draft.file ? [draft.file] : []);
      return draft;
    },
    write(draft) {
      const json = JSON.stringify(draft);
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = db
          .prepare(
            `
        INSERT INTO drafts VALUES(?,?,1,?)
        ON CONFLICT(owner,thread) DO UPDATE SET version=version+1, draft=excluded.draft WHERE version=?
      `,
          )
          .run(owner, thread, json === "{}" ? null : json, version);
        if (!result.changes) throw Error("Another view changed this draft. Reopen the Thread to reload it.");
        const files = draft.files ?? (draft.file ? [draft.file] : []);
        for (const file of previousFiles)
          if (file.token && !files.some((f) => f.token === file.token)) discard(file.token);
        db.exec("COMMIT");
        version++;
        for (const f of files) if (f.token) pending.delete(f.token);
        previousFiles = files;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    close: () => {
      for (const token of pending) discard(token);
      db.close();
    },
  };
}
