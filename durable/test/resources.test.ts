import assert from "node:assert/strict";
import { test } from "node:test";
import { catalog } from "../../protocol/api/operations.ts";
import { fixtures } from "../native/fixture.ts";
import { processTools } from "../native/processes.ts";
import { open } from "./native-client.ts";

type Client = Awaited<ReturnType<typeof open>>;
function owner(c: Client) {
  const generation = c.latest("state").head.generation;
  return {
    async read() {
      const key = crypto.randomUUID();
      await c.send({ kind: "resource", key, generation, action: { kind: "resources" } });
      const f = c.frames.find((b) => b.kind === "resourceResult" && b.key === key);
      assert.ok(f?.kind === "resourceResult" && f.result.kind === "resources");
      return f.result.choices;
    },
    async choose(key: string, expected: string, choice: string) {
      await c.send({ kind: "manage", generation, key, change: { kind: "useResources", expected, choice } });
      const result = c.frames.findLast((b) => "key" in b && b.key === key);
      assert.ok(result?.kind === "accepted" || result?.kind === "rejected");
      return result;
    },
  };
}

test("one selection across views, private inventory, pinned pending approval and restart", async (t) => {
  const c = await open(t, fixtures, undefined, undefined, { owner: true });
  const { read, choose } = owner(c);
  await c.thread.setHome("a");
  const first = await read();
  assert.equal(first.source, "session");
  assert.equal(first.selected, "a/test/small/auto");
  const choice = first.options.find((o) => o.tree === "b" && o.computer === "builder")!;
  const prior = c.frames.findLast((f) => f.kind === "state")!.head;
  assert.equal((await choose("set", first.revision, choice.id)).kind, "accepted");
  assert.ok(c.latest("state").head.entryId > prior.entryId);
  assert.deepEqual(c.events(), []);
  assert.equal((await choose("second", first.revision, "inherit")).kind, "rejected");
  const second = await read();
  assert.equal(second.source, "thread");
  assert.equal(second.selected, choice.id);
  assert.equal((await choose("bad", second.revision, "b/test/small/on-builder")).kind, "rejected");
  await c.submit("one", "run build");
  const proposal = await c.wait("toolProposed");
  assert.match(proposal.summary, /b\/src.*large.*builder/);
  assert.equal((await choose("files", second.revision, "a")).kind, "accepted");
  await c.submit("two", "read notes");
  await c.restart();
  assert.equal((await choose("set", first.revision, choice.id)).kind, "accepted");
  assert.equal((await choose("set", first.revision, "a")).kind, "rejected");
  assert.equal((await read()).selected, "a");
  await c.command("ok", "one", {
    kind: "answer",
    requestId: proposal.approvalId,
    answer: { kind: "decision", allow: true },
  });
  await c.wait("turnEnded", 2);
  assert.deepEqual(
    c
      .events()
      .filter((e) => e.kind === "assistant")
      .map((e) => e.text),
    ["Received b build", "Received a"],
  );
  assert.equal((await choose("reset", (await read()).revision, "inherit")).kind, "accepted");
  const reset = await read();
  assert.equal(reset.selected, first.selected);
  assert.notEqual(reset.revision, first.revision);
  assert.equal((await choose("stale", first.revision, "b")).kind, "rejected");
  assert.ok(!JSON.stringify(c.events()).includes(choice.id));
});

test("a lost offer blocks new tools and never redirects a pinned tree", async (t) => {
  let available = true;
  const c = await open(
    t,
    (sql, atomic) => {
      const f = fixtures(sql, atomic);
      return {
        ...f,
        defaults: { tree: "a" },
        resources: () => f.resources!().filter((o) => available || o.tree === "a"),
      };
    },
    undefined,
    undefined,
    { owner: true },
  );
  const { read, choose } = owner(c);
  await choose("pin", (await read()).revision, "b");
  const old = await read();
  available = false;
  const lost = await read();
  assert.equal(lost.source, "unavailable");
  assert.equal(lost.selected, null);
  assert.equal((await choose("old", old.revision, "inherit")).kind, "rejected");
  await c.submit("one", "read notes");
  await c.wait("turnEnded");
  assert.equal(
    c.events().some((e) => e.kind === "toolStarted"),
    false,
  );
  await choose("new", lost.revision, "inherit");
  await c.submit("two", "read notes");
  await c.wait("turnEnded", 2);
  assert.ok(c.events().some((e) => e.kind === "assistant" && e.text === "Received a"));
});

test("files-only choices stop shell and Terminal before a Process plan, and Pi cannot choose", async (t) => {
  let attempts = 0;
  const c = await open(
    t,
    (sql, atomic, id) => ({
      ...fixtures(sql, atomic),
      processes: processTools(
        {
          person: async () => {
            throw Error("unreachable");
          },
          agent: async () => {
            attempts++;
            throw Error("unreachable");
          },
        },
        id,
      ),
    }),
    undefined,
    undefined,
    { owner: true },
  );
  const { read, choose } = owner(c);
  assert.equal((await choose("pin", (await read()).revision, "a")).kind, "accepted");
  for (const [i, command] of ["run build", "terminal", "read notes"].entries()) {
    await c.submit(String(i), command);
    await c.wait("turnEnded", i + 1);
  }
  assert.equal(attempts, 0);
  assert.ok(c.events().some((e) => e.kind === "assistant" && e.text === "Received a"));
  for (const caller of ["agent", "parent"] as const)
    assert.ok(catalog(caller, true).every((o) => !/resources/i.test(o.name)));
  const guest = await open(t);
  const generation = guest.latest("state").head.generation;
  await assert.rejects(
    guest.send({ kind: "resource", generation, key: "read", action: { kind: "resources" } }),
    /owner/,
  );
  await guest.send({
    kind: "manage",
    generation,
    key: "write",
    change: { kind: "useResources", choice: "a", expected: "test" },
  });
  assert.equal(guest.latest("rejected").reason, "forbidden");
});
