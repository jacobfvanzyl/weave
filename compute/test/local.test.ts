import { checkReceipt } from "./support.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { readFileSync } from "node:fs";
import { register, type ExecutionReport } from "../index.ts";
import { LocalMachine } from "../node.ts";
import { sandbox, untilDone, instance } from "./support.ts";
const binary = process.env.COMPUTE_BINARY ?? resolve(import.meta.dirname, "../cli/target/debug/compute");
const computer = "local";
function local(t: Parameters<typeof sandbox>[0]) {
  const { root, db } = sandbox(t);
  const open = () =>
    instance(
      register(new LocalMachine({ id: computer, binary, root: join(root, "state") }), db("provider")),
      db("controller"),
    );
  return { root, open };
}
test("literal arguments, separate streams, restart, a missing command, a replay gap", async (t) => {
  const { root, open } = local(t);
  let c = open();
  const raw = { computer, key: "literal", program: { argv: ["printf", "%s", "a\n'b$(); && echo hi > c"] } };
  const a = await c.exec(raw);
  await c.tick();
  await c.close();
  c = open();
  assert.equal((await untilDone(c, a.info.id)).info.exitCode, 0);
  const b = (await c.request({ kind: "output", id: a.info.id })) as ExecutionReport;
  assert.equal(Buffer.from(b.output[0].data, "base64").toString(), raw.program.argv[2]);
  const bad = await c.exec({ computer, key: "missing", program: { argv: ["/not-a-command"] } });
  assert.equal((await untilDone(c, bad.info.id)).info.exitCode, 127);
  const large = {
    computer,
    key: "tail",
    program: { script: "printf x >a; head -c 100000 /dev/zero; echo oops >&2; exit 7" },
  };
  const id = (await c.exec(large)).info.id;
  assert.equal((await untilDone(c, id)).info.exitCode, 7);
  await checkReceipt(c, large, id);
  const logs = (await c.request({ kind: "output", id })) as ExecutionReport;
  assert.equal(logs.gap, true);
  assert.equal(readFileSync(join(root, "state/work/a"), "utf8"), "x");
  await c.close();
});
test("PTY is retained on restart and input and stop use the original receipt", async (t) => {
  const { open } = local(t);
  let c = open();
  const p = await c.exec({
    computer,
    key: "pty",
    program: { script: 'read x; echo "got $x"; stty size', pty: true },
  });
  const id = p.info.id;
  await c.tick();
  await c.close();
  c = open();
  await c.request({ kind: "resize", key: "size", id, columns: 81, rows: 33, epoch: 0 });
  await c.request({ kind: "input", key: "in", id, text: "Hello\n", epoch: 0 });
  assert.equal((await untilDone(c, id)).info.exitCode, 0);
  const log = (await c.request({ kind: "output", id })) as ExecutionReport;
  assert.match(
    Buffer.concat(log.output.map((x) => Buffer.from(x.data, "base64"))).toString(),
    /got Hello\s+33 81/,
  );
  const a = await c.exec({ computer, key: "cancel", program: { script: "sleep 24" } });
  await c.tick();
  await c.request({ kind: "stop", key: "stop", id: a.info.id });
  assert.equal((await untilDone(c, a.info.id)).info.state, "cancelled");
  await c.close();
});
test("wait for descendants and stop them even after the command leader exits", async (t) => {
  const { open, root } = local(t);
  const c = open();
  t.after(() => c.close());
  const p = await c.exec({
    computer,
    key: "children",
    program: { script: "(sleep .2;echo done >after) >/dev/null 2>&1 & exit 7" },
  });
  assert.equal((await untilDone(c, p.info.id)).info.exitCode, 7);
  assert.equal(readFileSync(join(root, "state/work/after"), "utf8"), "done\n");
  const q = await c.exec({ computer, key: "cancel-child", program: { script: "sleep 15 & exit 7" } });
  await c.tick();
  await new Promise((r) => setTimeout(r, 140));
  await c.request({ kind: "stop", id: q.info.id, key: "cancel" });
  assert.equal((await untilDone(c, q.info.id)).info.state, "cancelled");
});
