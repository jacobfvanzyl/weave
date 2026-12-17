import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { connectedFixtures } from "../native/fixture.ts";
import { controller, fixture } from "./pool.ts";
import { request, until } from "./local-sprites.ts";
import { open } from "./native-client.ts";

const { computer, environment } = request;
const answer = (requestId: string | null | undefined, allow = true) => ({
  kind: "answer",
  requestId,
  answer: { kind: "decision", allow },
});

async function thread(t: TestContext) {
  const a = await fixture(t),
    b = await fixture(t, "another");
  const c = controller(t, [a.offer, b.offer]);
  const selections: string[] = [];
  const client = await open(t, async (sql, atomic, caller) => ({
    ...(await connectedFixtures(sql, atomic, caller)),
    session: (id) => ({ tree: "a", directory: id, environment: environment.id, compute: id }),
    compute: c.pool.service(caller, {
      ...a.policy,
      resolve: (r) => {
        selections.push(r.home!);
        return { ...a.policy.resolve(r)!, override: r.compute === "a" ? computer : "another" };
      },
    }),
  }));
  await client.thread.setHome("a");
  return { a, b, c, client, selections };
}

test("Pi keeps the approved placement after a move, queue restart and a lost launch reply", async (t) => {
  const { a, b, c, client, selections } = await thread(t);
  a.flags.online = false;
  await client.submit("1", "run echo original");
  const proposal = await client.wait("toolProposed");
  assert.equal(proposal.tool, "weave_shell");
  assert.match(proposal.summary, /Computer linux .*come online/);
  assert.match(proposal.summary, /a\/a at revision 3/);
  assert.match(proposal.summary, /echo original/);
  assert.equal(a.state.creates + b.state.creates, 0);
  await client.thread.setHome("b");
  await client.restart();
  await client.command("answer", "1", answer(proposal.approvalId));
  await until(() => c.pool.status(computer).queued === 1);
  assert.equal(a.state.creates + b.state.creates, 0);
  await c.restart();
  await client.restart();
  a.flags.online = true;
  await until(() => a.state.input.length > 0);
  assert.equal(a.state.exec[0].searchParams.get("dir"), "/workspace/a");
  await a.restart();
  await c.restart();
  await client.restart();
  await until(() => a.state.resume.length > 0);
  a.state.socket!.send(Buffer.from([3, 0]));
  assert.equal((await client.wait("toolEnded")).outcome, "succeeded");
  await client.wait("turnEnded");
  assert.equal(a.state.exec.length, 1);
  assert.equal(a.state.publications, 1);
  assert.equal(a.state.deletes, 1);
  assert.equal(b.state.creates, 0);
  assert.deepEqual(selections, ["a"]);
  a.flags.revision = a.state.revision;
  await client.submit("2", "run echo elsewhere");
  const next = await client.wait("toolProposed", 2);
  assert.match(next.summary, /another/);
  assert.notEqual(next.approvalId, proposal.approvalId);
  assert.deepEqual(selections, ["a", "b"]);
  await client.command("deny", "2", answer(next.approvalId, false));
  await client.wait("turnEnded", 2);
  assert.equal(b.state.creates, 0);
  assert.doesNotMatch(
    JSON.stringify(client.events()),
    /private-sprite|only-a-local-test-token|weave-env-[a-f0-9]{8}-|owner-/,
  );
});

test("Pi withdraws a queued command on cancellation, even after restart", async (t) => {
  const { a, b, c, client } = await thread(t);
  a.flags.online = false;
  await client.submit("1", "run never");
  await client.command("answer", "1", answer((await client.wait("toolProposed")).approvalId));
  await until(() => c.pool.status(computer).queued === 1);
  await client.restart();
  await client.command("cancel", "1", { kind: "cancel" });
  a.flags.online = true;
  assert.equal((await client.wait("turnEnded")).outcome.kind, "cancelled");
  assert.equal(c.pool.status(computer).queued, 0);
  assert.equal(a.state.creates + b.state.creates, 0);
});

test("file and MCP operations do not request placement, even with a compute policy selected", async (t) => {
  const { a, b, c, client, selections } = await thread(t);
  for (const [i, text] of ["read notes", "edit updated", "mcp lookup"].entries()) {
    const id = String(i + 1);
    await client.submit(id, text);
    const { approvalId } = await client.wait("toolProposed", i + 1);
    if (approvalId) await client.command("ok" + id, id, answer(approvalId));
    assert.equal((await client.wait("toolEnded", i + 1)).outcome, "succeeded");
    await client.wait("turnEnded", i + 1);
  }
  assert.deepEqual(selections, []);
  assert.equal(c.db.prepare("SELECT count(*) AS n FROM compute_queue").get()?.n, 0);
  assert.equal(a.state.creates + b.state.creates, 0);
});

test("cancelling Pi while preflight is in flight fences admission before any lease", async (t) => {
  const { a, c, client } = await thread(t);
  const reading = Promise.withResolvers<number>();
  let pending = false;
  a.offer.provider.revision = () => {
    pending = true;
    return reading.promise;
  };
  await client.submit("1", "run not-now");
  await client.command("answer", "1", answer((await client.wait("toolProposed")).approvalId));
  await until(() => pending);
  await client.command("cancel", "1", { kind: "cancel" });
  reading.resolve(a.state.revision);
  assert.equal((await client.wait("turnEnded")).outcome.kind, "cancelled");
  assert.equal(a.state.creates, 0);
  assert.equal(c.pool.status(computer).queued, 0);
});
