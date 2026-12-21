import { test } from "node:test";
import assert from "node:assert/strict";
import type { ExecutionReport } from "../index.ts";
import { checkReceipt, untilDone } from "./support.ts";
import { command, computer, fixture } from "./sprite.fixture.ts";
for (const mode of ["command", "spend", "unknown", "scope"] as const)
  test("assigned Sprite · " + mode, async (t) => {
    const { open, events, state } = await fixture(t, mode);
    let c = open();
    t.after(() => c.close());
    assert.equal(c.inspect(computer).price.monthlyLimitMicros, 5e6);
    assert.equal(c.list().length, 1);
    assert.equal(events.length, 0);
    await assert.rejects(c.exec({ ...command, work: { kind: "directory", reference: "unavailable" } }));
    const {
      info: { id },
    } = await c.exec(command);
    const result = await untilDone(c, id);
    if (mode === "command") {
      assert.equal(result.info.exitCode, 7, JSON.stringify(result));
      const logs = (await c.request({ kind: "output", id })) as ExecutionReport;
      assert.equal(logs.output.map((f) => Buffer.from(f.data, "base64")).join(""), "ok!");
      await c.tick();
      assert.deepEqual(state(), { starts: 1, status: "cold" });
    } else if (mode === "unknown") assert.equal(result.info.state, "unknown");
    else {
      assert.equal(result.info.exitCode, null);
      assert.deepEqual(state(), { starts: 0, status: "cold" });
    }
    await c.close();
    c = open();
    assert.equal((await c.exec(command)).info.id, id);
    if (mode === "command") await checkReceipt(c, command, id);
    assert.equal(state().starts, mode === "spend" || mode === "scope" ? 0 : 1);
    assert.equal(
      events.some((e) => e.startsWith("DELETE")),
      false,
    );
  });
