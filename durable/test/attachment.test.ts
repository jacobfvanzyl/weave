import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { fixture } from "./pool.ts";
import { TransferPending } from "../../compute/engine/receipts.ts";
import { attachments, finishAttachment } from "../cloud/attachments.ts";
import type { CommandResult } from "../../protocol/thread/v2.ts";

test("preload releases every window and resumes from durable progress on exact retry", async (t) => {
  const a = await fixture(t);
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const rev = a.state.revision;
  const action = { kind: "attach", key: "attempt", tree: "working", computer: "named" } as const;
  const begin = () => attachments(db).begin("person", action);
  const owner = () => true;
  const next = begin();
  const old = next.id;
  assert.equal(next.pin(rev), rev);
  Object.defineProperty(a.offer.provider, "materialize", {
    value: async () => {
      throw new TransferPending(3);
    },
  });
  await assert.rejects(a.offer.provider.preload(old, rev, owner), TransferPending);
  assert.equal(a.offer.provider.reservation(old)?.state, "released");
  await a.restart();
  await assert.rejects(
    a.offer.provider.preload(begin().id, rev, owner),
    (e) => e instanceof TransferPending && e.remaining === 3,
  );
  assert.equal(a.state.exec.length, 0);
  const stages: number[] = [];
  const result = await finishAttachment<CommandResult>(async () => {
    const page = begin();
    assert.equal(page.pin(rev + 1), rev);
    if (page.id === old) {
      stages.push(3);
      return page.checkpoint(3);
    }
    if (page.id.endsWith(":3")) {
      stages.push(0);
      return page.checkpoint(0);
    }
    assert.throws(() => page.checkpoint(0));
    assert.ok(page.id.endsWith(":0"));
    Object.defineProperty(a.offer.provider, "materialize", { value: async () => {} });
    await a.offer.provider.preload(page.id, rev, owner);
    assert.equal(a.offer.provider.reservation(page.id)?.state, "released");
    return page.finish({
      kind: "attached",
      attachment: {
        tree: action.tree,
        computer: action.computer,
        name: "Test",
        explicit: true,
        busy: false,
        revision: rev,
      },
    });
  });
  assert.deepEqual(stages, [3, 0]);
  assert.equal(result.kind, "attached");
  assert.equal(a.state.exec.length, 0);
  assert.deepEqual(begin().receipt, result);
  assert.throws(() => attachments(db).begin("person", { ...action, computer: "unrelated" }));
  await assert.rejects(
    finishAttachment<CommandResult>(async () => ({ kind: "attachmentProgress", remaining: 2 })),
    /No attachment progress/,
  );
});
