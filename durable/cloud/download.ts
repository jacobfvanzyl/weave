// One fixed route. The path, pin and proof travel only in request headers.
// Neither operator credentials nor a URL from a reply can select a file.
import { decode, type Devices } from "./devices.ts";
import { fileBlocks, type FileStream, type OpenFile } from "./file-stream.ts";
import { allowed } from "../../pandofs/cloud/path.ts";

export const downloadRoute = "/tree/file";
const digest = /^[a-f0-9]{64}$/;
const cache = "private, no-store, no-transform";
const fail = (status: number) => new Response(null, { status, headers: { "Cache-Control": cache } });

export async function download(request: Request, devices: Devices, open: OpenFile) {
  const h = request.headers;
  const encoded = h.get("X-Weave-Path") ?? "";
  const revision = h.get("X-Weave-Revision");
  const project = h.get("X-Weave-Project");
  const range = h.get("Range");
  const match = h.get("If-Match");
  // Only a full download or a pinned, open-ended continuation is supported.
  // A resume can never silently start again or follow a newer head.
  if (
    !/^[\w-]{1,683}$/.test(encoded) ||
    (project !== null && !/^p-[0-9a-f]{20}$/.test(project)) ||
    (revision !== null && !digest.test(revision)) ||
    (range === null
      ? match !== null
      : !revision || !/^bytes=[1-9]\d{0,8}-$/.test(range) || !match || !/^"[a-f0-9]{64}"$/.test(match)) ||
    h.has("If-Range") ||
    h.has("If-None-Match") ||
    h.has("If-Modified-Since") ||
    h.has("If-Unmodified-Since")
  )
    return fail(404);
  let path: string, active: () => boolean;
  try {
    path = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(decode(encoded));
    const target = [
      "GET",
      request.url,
      encoded,
      revision ?? "-",
      range ?? "-",
      match ?? "-",
      ...(project ? [project] : []),
    ].join(" ");
    active = await devices.claimDownload(h.get("Authorization") ?? "", target);
  } catch {
    return fail(403);
  }
  if (!allowed(path)) return fail(403);
  const offset = range ? Number(range.slice(6, -1)) : 0;
  const file = await open({
    path,
    ...(project ? { project } : {}),
    revision: revision ?? undefined,
    offset,
  }).catch(() => 503);
  if (typeof file === "number") return fail(file);
  const discard = async (status: number) => {
    await file.body.cancel().catch(() => {});
    return fail(status);
  };
  if (!active()) return discard(403);
  if (
    file.path !== path ||
    !digest.test(file.id) ||
    !digest.test(file.revision) ||
    file.base.revisionId !== file.revision ||
    (revision && file.revision !== revision) ||
    !Number.isSafeInteger(file.size) ||
    file.size < 0 ||
    file.size > 256 << 20 ||
    file.offset !== offset ||
    file.length !== file.size - offset
  )
    return discard(503);
  const etag = '"' + file.id + '"';
  if (match && etag !== match) return discard(412);
  if (range && offset >= file.size) return discard(416);
  const headers = new Headers({
    "X-Weave-Path": encoded,
    "X-Weave-Revision": file.revision,
    "X-Weave-Size": String(file.size),
    "Content-Type": "application/octet-stream",
    "Content-Disposition": "attachment",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": cache,
    "Accept-Ranges": "bytes",
    ETag: etag,
  });
  if (range) headers.set("Content-Range", "bytes " + offset + "-" + (file.size - 1) + "/" + file.size);
  // For an empty file even a failure to read its blob would look like a
  // successful zero-byte HTTP response. Verify EOF before sending headers.
  if (!file.length) {
    const reader = file.body.getReader();
    try {
      if (!(await reader.read()).done) return fail(503);
      return active() ? new Response(new Uint8Array(), { headers }) : fail(403);
    } catch {
      return fail(503);
    } finally {
      await reader.cancel().catch(() => {});
    }
  }
  const { readable, writable } = new FixedLengthStream(file.length);
  void forward(file, writable, active);
  return new Response(readable, { status: range ? 206 : 200, headers });
}

async function forward(file: FileStream, sink: WritableStream<Uint8Array>, active: () => boolean) {
  const writer = sink.getWriter();
  try {
    for await (const bytes of fileBlocks(file, 128 << 10)) {
      if (!active()) throw Error("Device revoked");
      await writer.write(bytes);
    }
    await writer.close();
  } catch (error) {
    // Truncate the HTTP response. Never append an error to user bytes.
    await writer.abort(error).catch(() => {});
  }
}
