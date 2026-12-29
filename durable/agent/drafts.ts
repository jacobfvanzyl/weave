import { randomUUID } from "node:crypto";
import { chmodSync, constants, lstatSync, mkdirSync } from "node:fs";
import { open } from "node:fs/promises";
import { basename, join } from "node:path";
import { setImmediate } from "node:timers/promises";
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
    async stage(source, signal, progress) {
      const handle =
        typeof source === "string"
          ? await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
          : undefined;
      const token = randomUUID();
      pending.add(token);
      try {
        const info = await handle?.stat();
        const image =
          typeof source === "string"
            ? undefined
            : Buffer.from(source.buffer, source.byteOffset, source.byteLength);
        const size = info?.size ?? image?.length ?? 0;
        let name: string;
        if (typeof source === "string") {
          name = basename(source);
          if (!info?.isFile() || name.length > 255 || /[\\\p{Cc}\p{Bidi_Control}]/u.test(name)) throw Error();
        } else {
          const format = detectType(Buffer.from(source.subarray(0, 12)));
          if (!format.startsWith("image/")) throw Error("Unsupported clipboard image");
          const extension = format.slice(6);
          let n = 1;
          do {
            name = "Screenshot " + n++ + "." + extension;
          } while (previousFiles.some((file) => file.name === name));
        }
        if (!size) {
          pending.delete(token);
          return { name, mediaType: "text/plain", data: "" };
        }
        const buf = Buffer.alloc((3 * chunkSize) / 4);
        const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
        let text = !image,
          mediaType = "",
          single = "";
        const insert = db.prepare("INSERT INTO draft_parts VALUES(?,?,?,?,?)");
        for (let offset = 0; offset < size; ) {
          signal.throwIfAborted();
          const length = Math.min(buf.length, size - offset);
          if (handle) {
            const { bytesRead } = await handle.read(buf, 0, length, offset);
            if (bytesRead !== length) throw Error("Source changed");
          } else if (offset) {
            // Give Ctrl+C and detach a chance between snapshot writes.
            await setImmediate();
          }
          signal.throwIfAborted();
          const part = image ? image.subarray(offset, offset + length) : buf.subarray(0, length);
          if (!offset) mediaType = detectType(part);
          if (text)
            try {
              if (decoder.decode(part, { stream: offset + length < size }).includes("\0")) text = false;
            } catch {
              text = false;
            }
          const data = part.toString("base64");
          if (size <= buf.length) single = data;
          else insert.run(owner, thread, token, (offset / 3) * 4, data);
          offset += length;
          progress(offset, size);
        }
        if (handle && info) {
          const after = await handle.stat();
          if (size !== after.size || info.ctimeMs !== after.ctimeMs) throw Error("Source changed");
        }
        if (text && mediaType === "application/octet-stream") mediaType = "text/plain";
        if (single) pending.delete(token);
        return single
          ? { name, mediaType, data: single }
          : { name, mediaType, token, size: 4 * Math.ceil(size / 3) };
      } catch (err) {
        if (db.isOpen) discard(token);
        throw err;
      } finally {
        await handle?.close();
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
