import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import sharp from "sharp";
import { attachments } from "../agent/attachments.ts";
import { localDrafts } from "../agent/drafts.ts";
import { chunkSize } from "../agent/client.ts";

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "weave-files-"));
  const root = join(dir, "objects");
  const store = attachments(root);
  const drafts = localDrafts(dir, "viewer", "thread");
  t.after(() => {
    drafts.close();
    rmSync(dir, { force: true, recursive: true });
  });
  async function upload(bytes: Buffer) {
    const path = join(dir, "fixture");
    writeFileSync(path, bytes);
    const ctrl = new AbortController();
    const file = await drafts.stage!(path, ctrl.signal, () => {});
    const { name, mediaType } = file;
    const view = store.open(ctrl.signal);
    const id = crypto.randomUUID();
    const size = file.data === undefined ? file.size : file.data.length;
    for (let offset = 0; offset < Math.max(size, 1); offset += chunkSize) {
      const data = file.data ?? drafts.part!(file.token!, offset);
      assert.deepEqual(await view.upload({ kind: "upload", name, mediaType, id, offset, data, size }), {
        kind: "upload",
        next: offset + data.length,
      });
    }
    const picks = view.picks([{ kind: "attachment", id, mediaType }])!;
    picks.publish!();
    view.clear([{ id }]);
    const ref = picks.originals![0];
    const original = await store.original(ref, 0);
    assert.equal(original.kind, "attachment");
    assert.deepEqual(Buffer.from(original.data, "base64"), bytes.subarray(0, 192 * 1024));
    return { ref, content: picks.content };
  }
  return { dir, root, store, upload };
}

test("small documents inline, large UTF-8 originals page and search across chunks, binary stays private", async (t) => {
  const { store, upload, root } = setup(t);
  const small = await upload(Buffer.from("small source"));
  assert.match(JSON.stringify(small.content), /small source/);
  const large = await upload(
    Buffer.from("a".repeat(32767) + "🌲" + "b".repeat(32763) + "NEEDLE" + "c".repeat(700000)),
  );
  assert.doesNotMatch(JSON.stringify(large.content), /NEEDLE/);
  assert.match((await store.read(large.ref, {})).text!, /continue at byte 32767 /);
  assert.match((await store.read(large.ref, { offset: 32767 })).text!, /^🌲/);
  assert.match((await store.read(large.ref, { format: "search", query: "NEEDLE" })).text!, /byte 65534/);
  const raw = Buffer.from("PK\x03\x04\0private");
  const binary = await upload(raw);
  assert.equal(binary.ref.mediaType, "application/zip");
  assert.doesNotMatch(JSON.stringify(binary.content), /private/);
  assert.ok((await store.read(binary.ref, { format: "bytes" })).text?.endsWith(raw.toString("base64")));
  const empty = await upload(Buffer.alloc(0));
  assert.equal(empty.ref.bytes, 0);
  const id = large.ref.digest;
  writeFileSync(join(root, "v1/sha256/blob", id.slice(0, 2), id.slice(2)), Buffer.alloc(large.ref.bytes));
  assert.equal((await store.read(large.ref, {})).state, "failed");
});

test("partial uploads cannot be admitted or resumed across connections", async (t) => {
  const { store, root } = setup(t);
  const ctrl = new AbortController();
  const a = store.open(ctrl.signal);
  const id = crypto.randomUUID(),
    mediaType = "text/plain";
  const first = { kind: "upload" as const, id, name: "test", mediaType, offset: 0, data: "YWFh", size: 8 };
  assert.equal((await a.upload(first)).kind, "upload");
  assert.equal(a.picks([{ kind: "attachment", id, mediaType }]), undefined);
  assert.equal((await store.open().upload({ ...first, offset: 4 })).kind, "unavailable");
  ctrl.abort();
  assert.deepEqual(readdirSync(root), []);
  assert.equal((await a.upload(first)).kind, "unavailable");
});

test("image originals survive conversion to PNG input and later rendering", async (t) => {
  const { upload, store } = setup(t);
  for (const format of ["png", "jpeg", "gif", "webp", "tiff", "avif"] as const) {
    const source = await sharp({ create: { width: 45, height: 28, channels: 3, background: "red" } })
      .toFormat(format)
      .toBuffer();
    const { ref, content } = await upload(source);
    assert.equal(ref.mediaType, "image/" + format);
    assert.equal(content[1]?.type, "image", format);
    assert.equal(content[1].mimeType, "image/png");
    const result = await store.read(ref, { format: "render" });
    assert.equal(result.preview?.png, content[1].data);
  }
  const broken = await upload(Buffer.from([255, 216, 255, 0]));
  assert.equal(broken.content.length, 1);
  assert.equal((await store.read(broken.ref, { format: "render" })).state, "failed");
});

test("PDF extraction and rendered pages use the same private original", async (t) => {
  const { store, upload } = setup(t);
  const stream = "BT /F1 12 Tf 12 32 Td (Sample page) Tj ET";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    "<< /Length " + stream.length + " >>\nstream\n" + stream + "\nendstream",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let pdf = "%PDF-1.4\n",
    xref = "xref\n0 6\n0000000000 65535 f \n";
  for (const [i, obj] of objects.entries()) {
    xref += String(pdf.length).padStart(10, "0") + " 00000 n \n";
    pdf += i + 1 + " 0 obj\n" + obj + "\nendobj\n";
  }
  pdf += xref + "trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n" + pdf.length + "\n%%EOF\n";
  const { ref } = await upload(Buffer.from(pdf));
  assert.match((await store.read(ref, { page: 1 })).text!, /Page 1 of 1\s+Sample page/);
  assert.match((await store.read(ref, { format: "render", page: 1 })).preview!.png, /^iVBOR/);
  assert.equal((await store.read(ref, { page: 2 })).state, "failed");
});
