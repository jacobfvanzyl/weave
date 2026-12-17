import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  fauxProvider,
  fauxToolCall,
  fauxAssistantMessage as say,
} from "@earendil-works/pi-ai/providers/faux";
import { open } from "./native-client.ts";
import { fixtures, grant } from "../native/fixture.ts";
import { encode, digest } from "../native/publications.ts";
import { viewer } from "../platform/preview.ts";
import type { Body, Visual, ResourceAction } from "../../protocol/thread/v2.ts";
import type { View } from "../native/types.ts";

type Client = Awaited<ReturnType<typeof open>>;
function reader(c: Client, generation: string) {
  return async (action: ResourceAction) => {
    const key = randomUUID();
    await c.send({ kind: "resource", key, generation, action });
    const f = c.frames.find((b) => b.kind === "resourceResult" && b.key === key);
    assert.ok(f?.kind === "resourceResult");
    return f.result;
  };
}
const call = (tool: string, args: Record<string, string | number>) =>
  say(fauxToolCall(tool, args), { stopReason: "toolUse" });
const visual = (entryId: number, { handle, revision, sha256 }: Visual) => ({
  kind: "visual" as const,
  entryId,
  handle,
  revision,
  sha256,
});
const source = {
  title: "Three flights",
  text: "The evening trip saves $120. Book before 6pm.",
  html: "<h1>Secret source λ</h1>",
};

test("one publication commit, private preview, stale revision, replay on two clients and independent owner proof", async (t) => {
  const model = fauxProvider();
  const sha256 = await digest(encode(source.html));
  const expected = { state: "succeeded", title: source.title, text: source.text };
  let previewContent = "";
  model.setResponses([
    call("html_preview", { html: source.html, width: 390 }),
    ({ messages }) => {
      previewContent = JSON.stringify(messages.at(-1));
      return call("html_render", { title: expected.title, text: expected.text, sha256 });
    },
    say("Continue"),
  ]);
  const c = await open(
    t,
    (sql, atomic) => ({
      ...fixtures(sql, atomic),
      preview: async ({ width }) => ({
        png: "iVBORw0KGgo=",
        contentHeight: 60,
        contentWidth: width,
        messages: [],
      }),
    }),
    { ...grant(), provider: model.provider },
    undefined,
    { owner: true },
  );
  const generation = c.latest("state").head.generation;
  const read = reader(c, generation);
  await c.submit("one", "Compare trips");
  await c.wait("turnEnded");
  assert.match(previewContent, /iVBORw0KGgo/);
  assert.match(previewContent, new RegExp(sha256));
  const event = c.frames.find((b) => b.kind === "entry" && b.item.kind === "toolEnded" && b.item.visual);
  assert.ok(event?.kind === "entry" && event.item.kind === "toolEnded" && event.item.visual);
  const v = event.item.visual;
  assert.equal(v.revision, 1);
  assert.equal(v.bytes, encode(source.html).length);
  assert.equal(v.sha256, sha256);
  const request = visual(event.cursor.entryId, v);
  const second: Body[] = [];
  const view: View = {
    send: (f) => second.push(f.body),
    attach(v) {
      this.attached = v;
    },
  };
  const send = (body: unknown) => c.thread.receive(c.frame(body), view);
  await send({ kind: "attach" });
  const body = { kind: "resource", key: "private", action: request, generation };
  assert.doesNotMatch(JSON.stringify([...second, ...c.frames]), /Secret source|iVBORw0/);
  await assert.rejects(send(body), /attached owner/);
  view.owner = true;
  await send({ ...body, generation: "wrong" });
  assert.deepEqual(second.at(-1), { kind: "resourceResult", key: body.key, result: { kind: "unavailable" } });
  await send(body);
  assert.deepEqual(second.at(-1), {
    kind: "resourceResult",
    key: body.key,
    result: { kind: "visual", html: source.html },
  });
  assert.equal(
    c.frames.some((f) => f.kind === "resourceResult"),
    false,
  );
  for (const change of [{ entryId: 1 }, { sha256: "mismatch" }, { handle: "v-other" }, { revision: 7 }])
    assert.deepEqual(await read({ ...request, ...change }), { kind: "unavailable" });
  const next = { ...source, html: "<p>Revised</p>", handle: v.handle, revision: 1 };
  model.setResponses([call("html_render", next), say("Saved"), call("html_render", next), say("Stale")]);
  await c.submit("two", "update");
  await c.wait("turnEnded", 2);
  await c.submit("stale", "race");
  await c.wait("turnEnded", 3);
  assert.equal((await c.wait("toolEnded", 4)).outcome, "failed");
  await c.thread.closeThread();
  await c.restart();
  const revisions = c
    .events()
    .flatMap((i) => (i.kind === "toolEnded" && i.visual ? [i.visual.revision] : []));
  assert.deepEqual(revisions, [1, 2]);
  assert.doesNotMatch(JSON.stringify(c.frames), /Secret source|<p>Revised|iVBORw0/);
  assert.deepEqual(await read(request), { kind: "visual", html: source.html });
  const recent = c.frames.find(
    (f) => f.kind === "entry" && f.item.kind === "toolEnded" && f.item.visual?.revision === 2,
  );
  assert.ok(recent?.kind === "entry" && recent.item.kind === "toolEnded" && recent.item.visual);
  assert.deepEqual(await read(visual(recent.cursor.entryId, recent.item.visual)), {
    kind: "visual",
    html: next.html,
  });
});

test("owner uploads are uncommitted until submit, prompt bytes stay private even in the queue, reconnect and exact retry", async (t) => {
  const model = fauxProvider();
  let modelInput = "";
  model.setResponses([
    say(fauxToolCall("weave_ask", { question: "Ready?" }), { stopReason: "toolUse" }),
    say("Acknowledged"),
    ({ messages }) => {
      modelInput = JSON.stringify(messages.at(-1));
      return say("Done");
    },
  ]);
  const c = await open(t, fixtures, { ...grant(), provider: model.provider }, undefined, { owner: true });
  const read = reader(c, c.latest("state").head.generation);
  await c.submit("wait", "ask");
  const q = await c.wait("question");
  const doc = {
    id: randomUUID(),
    mediaType: "text/plain",
    name: "note.txt",
    data: Buffer.from("private π").toString("base64"),
  };
  const img = { id: randomUUID(), mediaType: "image/jpeg", name: "image.jpg", data: "/9j/4AAQSkZJRg==" };
  const picks = [doc, img];
  const prompt = {
    kind: "submit",
    prompt: [
      { kind: "text", text: "check" },
      ...picks.map(({ id, mediaType }) => ({ kind: "attachment", id, mediaType })),
    ],
  };
  assert.equal((await c.command("premature", "two", prompt)).kind, "rejected");
  for (const file of picks) {
    const upload = { kind: "upload" as const, ...file, size: file.data.length, offset: 0 };
    assert.deepEqual(await read({ ...upload, name: "../bad" }), { kind: "unavailable" });
    assert.deepEqual(await read({ ...upload, data: file.data.slice(0, 4) }), { kind: "upload", next: 4 });
    assert.deepEqual(await read(upload), { kind: "unavailable" });
    assert.deepEqual(await read({ ...upload, offset: 4, data: file.data.slice(4) }), {
      kind: "upload",
      next: upload.size,
    });
  }
  assert.equal((await c.command("submit", "two", prompt)).kind, "accepted");
  assert.deepEqual(c.latest("state").queued, [{ kind: "input", turnId: "two", text: "check" }]);
  await c.restart();
  assert.equal((await c.command("submit", "two", prompt)).kind, "accepted");
  await c.command("answer", "wait", {
    kind: "answer",
    requestId: q.requestId,
    answer: { kind: "text", text: "go" },
  });
  await c.wait("turnEnded", 2);
  assert.match(modelInput, /private π/);
  assert.ok(modelInput.includes(img.data));
  assert.doesNotMatch(JSON.stringify(c.frames), /private π|SkZJR/);
  const event = c.frames.find(
    (f) => f.kind === "entry" && f.item.kind === "input" && f.item.turnId === "two",
  );
  assert.ok(event?.kind === "entry");
  for (const { id, data } of picks) {
    const action: ResourceAction = {
      kind: "attachment" as const,
      id,
      entryId: event.cursor.entryId,
      offset: 0,
    };
    assert.deepEqual(await read({ ...action, entryId: 1 }), { kind: "unavailable" });
    assert.deepEqual(await read(action), { kind: "attachment", data });
  }
});
test("file snapshots stay scoped through a move during approval, revocation, detachment and restart", async (t) => {
  const model = fauxProvider();
  const inputs = { path: "chart.html", title: "Pinned", text: "Use the blue route." };
  const render = () => call("html_render", inputs);
  model.setResponses([
    render(),
    call("weave_edit", { path: "notes", text: "change" }),
    render(),
    say("Finished"),
  ]);
  const selected: string[] = [];
  let revoked = false;
  const c = await open(
    t,
    (sql, atomic) => {
      const tools = fixtures(sql, atomic);
      tools.files.resolve = ({ tree, home }) => (revoked ? null : { tree, home, grant: tree + "/scope" });
      tools.files.authorized = (op) => !revoked && op.target.grant === op.target.tree + "/scope";
      tools.files.pin = async (t) => ({ revision: 1, revisionId: t.tree + "/1" });
      tools.files.resource = async (target, path, offset, count) => {
        assert.equal(path, "chart.html");
        assert.equal(target.revisionId, target.tree + "/1");
        const bytes = encode("<div>" + target.tree + " private file</div>");
        return { size: bytes.length, bytes: bytes.slice(offset, offset + count) };
      };
      tools.files.start = async (c) => {
        selected.push(c.target.tree!);
        return { state: "succeeded", edit: { path: "notes", before: "before text", after: "after text" } };
      };
      return tools;
    },
    { ...grant(), provider: model.provider },
    undefined,
    { owner: true },
  );
  const generation = c.latest("state").head.generation;
  const read = reader(c, generation);
  await c.thread.setHome("a");
  const choices = await read({ kind: "resources" });
  assert.equal(choices.kind, "resources");
  const expected = choices.choices.revision;
  assert.equal((await read({ kind: "tree", expected })).kind, "tree");
  const info = await read({ kind: "file", path: "chart.html" });
  assert.ok(info.kind === "file" && info.ticket && !info.data);
  const chunk = { kind: "file" as const, path: "chart.html", ticket: info.ticket };
  const other = await read({ kind: "file", path: "chart.html" });
  assert.ok(other.kind === "file" && other.ticket);
  const body = await read({ ...chunk, ticket: other.ticket });
  assert.ok(body.kind === "file" && atob(body.data!) === "<div>a private file</div>");
  assert.deepEqual(await read({ ...chunk, ticket: other.ticket }), { kind: "unavailable" });
  await c.submit("one", "Show files");
  const approval = await c.wait("toolProposed", 2);
  assert.ok(approval.approvalId);
  await c.thread.setHome("b");
  for (const action of [
    { kind: "tree" },
    { kind: "directory", path: "", hidden: false },
    { kind: "file", path: "chart.html" },
  ] as const)
    assert.deepEqual(await read({ ...action, expected }), { kind: "unavailable" });
  assert.deepEqual(await read(chunk), { kind: "unavailable" });
  await c.command("approve", "one", {
    kind: "answer",
    requestId: approval.approvalId,
    answer: { kind: "decision", allow: true },
  });
  await c.wait("turnEnded");
  assert.deepEqual(selected, ["a"]);
  await c.thread.setHome(null);
  revoked = true;
  await c.restart();
  assert.doesNotMatch(JSON.stringify(c.frames), /private file|before text|after text/);
  assert.deepEqual(await read({ kind: "file", path: "chart.html" }), { kind: "unavailable" });
  const pages = c.frames.flatMap((f) =>
    f.kind === "entry" && f.item.kind === "toolEnded" && f.item.visual
      ? [visual(f.cursor.entryId, f.item.visual)]
      : [],
  );
  assert.equal(pages.length, 2);
  assert.deepEqual(await read(pages[0]), { kind: "visual", html: "<div>a private file</div>" });
  assert.deepEqual(await read(pages[1]), { kind: "visual", html: "<div>b private file</div>" });
  const edit = c.frames.find((f) => f.kind === "entry" && f.item.kind === "toolEnded" && f.item.edit);
  assert.ok(edit?.kind === "entry");
  assert.deepEqual(await read({ kind: "edit", entryId: edit.cursor.entryId }), {
    kind: "edit",
    path: "notes",
    before: "before text",
    after: "after text",
  });
});
test(
  "optional private preview uses a fixed sandboxed helper",
  { skip: !process.env.WEAVE_PREVIEW_BIN },
  async () => {
    const preview = viewer(process.env.WEAVE_PREVIEW_BIN!)!;
    const reply = await preview({ html: "<p>Responsive page</p>", width: 390, dark: false });
    assert.equal(reply.contentWidth, 390);
    assert.match(reply.png, /^iVBORw/);
  },
);
