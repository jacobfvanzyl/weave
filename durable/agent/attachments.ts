import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { createReadStream, existsSync, readdirSync, unlinkSync } from "node:fs";
import { join, dirname } from "node:path";
import { promisify } from "node:util";
import { blobs } from "../../pandofs/blobs.ts";
import type { AttachmentStore, ObjectRef, Picks, Upload } from "../native/resources.ts";
import { unavailable } from "../native/resources.ts";
import type { Receipt } from "../native/types.ts";

const pageSize = 32768;
const run = promisify(execFile);
const helper = join(import.meta.dirname, "media.mjs");
const modules = [import.meta.dirname, dirname(import.meta.dirname)]
  .map((d) => join(d, "node_modules"))
  .find((p) => existsSync(join(p, "sharp")));
const picture = /^image\/(jpeg|png|gif|webp|heic|heif|avif|tiff)$/;
const pdf = "application/pdf";
async function decode(path: string, ref: ObjectRef, format: string, page: number, signal?: AbortSignal) {
  if (
    !modules ||
    !Number.isSafeInteger(page) ||
    page < 1 ||
    (!picture.test(ref.mediaType) && ref.mediaType !== pdf)
  )
    throw Error();
  const decoder =
    process.platform === "linux"
      ? [
          "/usr/bin/python3",
          "-IB",
          join(import.meta.dirname, "sandbox.py"),
          process.execPath,
          helper,
          modules,
        ]
      : [
          process.execPath,
          "--permission",
          "--allow-addons",
          "--allow-fs-read=" + helper,
          "--allow-fs-read=" + modules,
          "--allow-fs-read=" + path,
          helper,
        ];
  const { stdout } = await run(decoder[0], [...decoder.slice(1), path, ref.mediaType, format, String(page)], {
    signal,
    env: { PATH: "/usr/bin:/bin" },
    timeout: 60000,
    maxBuffer: 32 * 1024 * 1024,
  });
  return JSON.parse(stdout) as { pages?: number; text?: string; png?: string };
}
function textPage(data: Buffer, offset: number, size: number) {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const text = decoder.decode(data, { stream: offset + data.length < size });
  if (text.includes("\0")) throw Error();
  const next = offset + Buffer.byteLength(text);
  return text + (next < size ? "\n[continue at byte " + next + " of " + size + "]" : "");
}

// Retain enough overlap for a literal match split across two disk reads.
async function search(file: string, query: string, offset: number, signal?: AbortSignal) {
  const needle = Buffer.from(query);
  if (!needle.length || needle.length > pageSize) throw Error();
  let rest: Buffer = Buffer.alloc(0),
    start = offset,
    text = "",
    nextMatch = offset;
  for await (const chunk of createReadStream(file, { start: offset, signal })) {
    const data = Buffer.concat([rest, chunk]);
    let index = Math.max(0, nextMatch - start);
    while ((index = data.indexOf(needle, index)) !== -1) {
      const end = index + needle.length;
      text +=
        "byte " +
        (start + index) +
        " · " +
        data
          .subarray(Math.max(0, index - 120), Math.min(index + 300, end + 120))
          .toString()
          .replace(/[\r\n]+/g, " ") +
        "\n";
      if (text.length >= pageSize) return text + "[continue at byte " + (start + end) + "]";
      index = end;
      nextMatch = start + end;
    }
    const consumed = Math.max(0, data.length - needle.length + 1);
    start += consumed;
    rest = data.subarray(consumed);
  }
  return text || "No matches";
}

export function attachments(root: string): AttachmentStore {
  const store = blobs(root);
  // Called once under the Thread writer lock. Partial uploads are never
  // resumed by a new connection, including after process death.
  for (const name of readdirSync(root))
    if (/^\.upload-[a-f0-9-]{36}$/.test(name)) unlinkSync(join(root, name));

  async function read(
    ref: ObjectRef,
    args: Parameters<AttachmentStore["read"]>[1],
    signal?: AbortSignal,
  ): Promise<Receipt> {
    try {
      const file = await store.verify(ref, signal);
      const offset = Number(args.offset ?? 0);
      const format = args.format ?? (args.query ? "search" : picture.test(ref.mediaType) ? "render" : "text");
      if (!Number.isSafeInteger(offset) || offset < 0) throw Error();
      if (format === "bytes") {
        if (offset > ref.bytes) throw Error();
        const data = store.range(file, offset, 24576);
        return {
          state: "succeeded",
          text:
            "Base64 bytes " +
            offset +
            ".." +
            (offset + data.length) +
            " of " +
            ref.bytes +
            "\n" +
            data.toString("base64"),
        };
      }
      if (ref.mediaType === pdf || format === "render") {
        if (format !== "render" && format !== "text") throw Error();
        const page = Number(args.page ?? 1);
        const info = await decode(file, ref, String(format), page, signal);
        const title = "Page " + page + " of " + (info.pages ?? 1);
        if (info.png)
          return {
            state: "succeeded",
            text: title,
            preview: {
              png: info.png,
              sha256: createHash("sha256").update(Buffer.from(info.png, "base64")).digest("hex"),
            },
          };
        const bytes = Buffer.from(info.text ?? "");
        if (offset > bytes.length) throw Error();
        return {
          state: "succeeded",
          text:
            title +
            "\n" +
            (textPage(bytes.subarray(offset, offset + pageSize), offset, bytes.length) ||
              "No text. Request format render."),
        };
      }
      if (format === "search" && typeof args.query === "string")
        return { state: "succeeded", text: await search(file, args.query, offset, signal) };
      if (format !== "text" || offset > ref.bytes) throw Error();
      return { state: "succeeded", text: textPage(store.range(file, offset, pageSize), offset, ref.bytes) };
    } catch {
      return {
        state: signal?.aborted ? "cancelled" : "failed",
        text: "Attachment or page unavailable in this format. Check the offset, or request format bytes.",
      };
    }
  }

  return {
    read,
    async original(ref, offset, signal) {
      if (
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        offset % 4 ||
        (offset > 0 && (offset / 4) * 3 >= ref.bytes)
      )
        return unavailable;
      const file = await store.verify(ref, signal);
      return { kind: "attachment", data: store.range(file, (offset / 4) * 3, 192 * 1024).toString("base64") };
    },
    open(signal) {
      type Stage = ReturnType<typeof store.stage>;
      type Part = {
        stage: Stage;
        meta: Upload;
        next: number;
        done?: ReturnType<Stage["finish"]>;
        preview?: string;
      };
      const parts = new Map<string, Part>();
      let previewBudget = 8 * 1024 * 1024;
      function discard(id: string) {
        const part = parts.get(id);
        parts.delete(id);
        previewBudget += part?.preview?.length ?? 0;
        part?.stage.discard();
      }
      signal?.addEventListener(
        "abort",
        () => {
          for (const id of parts.keys()) discard(id);
        },
        { once: true },
      );
      return {
        async upload(a) {
          const { name, mediaType, id, size, data, offset } = a;
          if (
            signal?.aborted ||
            !/^[a-f0-9-]{36}$/.test(id) ||
            !name ||
            name.length > 255 ||
            /[\/\\\p{Cc}\p{Bidi_Control}]/u.test(name) ||
            !/^[\w.+-]+\/[\w.+-]+$/.test(mediaType) ||
            mediaType.length > 96 ||
            !Number.isSafeInteger(size) ||
            size < 0 ||
            size % 4 ||
            offset < 0 ||
            offset + data.length > size ||
            data.length > 96 * 1024 ||
            (size > 0 && !data) ||
            data.length % 4 ||
            (offset + data.length < size && data.includes("="))
          )
            return unavailable;
          const chunk = Buffer.from(data, "base64");
          if (chunk.toString("base64") !== data) return unavailable;
          let part = parts.get(id);
          try {
            if (!part) {
              if (offset !== 0) return unavailable;
              part = { stage: store.stage(), meta: { ...a, data: "" }, next: 0 };
              parts.set(id, part);
            }
            if (
              part.done ||
              part.next !== offset ||
              part.meta.size !== size ||
              part.meta.name !== name ||
              part.meta.mediaType !== mediaType
            )
              return unavailable;
            part.stage.write(chunk);
            part.next += data.length;
            if (part.next === size) {
              part.done = part.stage.finish();
              if (picture.test(mediaType) && previewBudget > 0) {
                const ref = { id, name, mediaType, ...part.done.ref };
                // Conversion failure must not destroy the original.
                const image = await decode(part.stage.temp, ref, "render", 1, signal).catch(() => undefined);
                if (signal?.aborted) return unavailable;
                if (image?.png && image.png.length <= previewBudget) {
                  part.preview = image.png;
                  previewBudget -= image.png.length;
                }
              }
            }
            return { kind: "upload", next: part.next };
          } catch {
            discard(id);
            return unavailable;
          }
        },
        picks(prompt) {
          const text = prompt
            .filter((p) => p.kind === "text")
            .map((p) => p.text)
            .join("\n");
          const content: Picks["content"] = text ? [{ type: "text", text }] : [];
          const originals: ObjectRef[] = [];
          const selected: ReturnType<Stage["finish"]>[] = [];
          let inline = pageSize;
          for (const p of prompt) {
            if (p.kind !== "attachment") continue;
            const part = parts.get(p.id);
            if (!part?.done || part.meta.mediaType !== p.mediaType || originals.some((f) => f.id === p.id))
              return;
            const { name, id, mediaType } = part.meta;
            const ref = { name, id, mediaType, ...part.done.ref };
            originals.push(ref);
            selected.push(part.done);
            let label =
              "Attachment " +
              JSON.stringify({ name, mediaType, bytes: ref.bytes, attachmentId: id }) +
              ". Read with weave_read path . and attachmentId. Use format text, search with query, bytes, or render. PDF pages and image frames start at 1.";
            if (mediaType.startsWith("text/") && ref.bytes <= inline) {
              try {
                const data = store.range(part.stage.temp, 0, ref.bytes);
                label += "\n" + textPage(data, 0, ref.bytes);
                inline -= ref.bytes;
              } catch {
                /* inspect original as bytes */
              }
            }
            content.push({ type: "text", text: label });
            if (part.preview) {
              content.push({ type: "image", mimeType: "image/png", data: part.preview });
            }
          }
          return {
            text,
            content,
            originals,
            publish() {
              for (const part of selected) part.publish();
            },
            attachments: originals.map(({ digest, ...meta }) => meta),
          };
        },
        clear(ids) {
          for (const { id } of ids) discard(id);
        },
      };
    },
  };
}
