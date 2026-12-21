import { checkReceipt } from "./support.ts";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { WebSocketServer } from "ws";
import { register, type ExecutionReport } from "../index.ts";
import { LocalMachine, ConnectedMachine, connect } from "../node.ts";
import { sandbox, untilDone, instance } from "./support.ts";
const binary = process.env.COMPUTE_BINARY ?? resolve(import.meta.dirname, "../cli/target/debug/compute");
test("outbound Computer authentication, disconnect after start, rejoin, control and one receipt", async (t) => {
  const { db, root } = sandbox(t);
  const key = randomBytes(32);
  const id = "outbound";
  const origin = new LocalMachine({ id, binary, root: join(root, "machine") });
  const remote = new ConnectedMachine(origin.description, key);
  const s = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  s.on("connection", (ws) => remote.accept(ws));
  await once(s, "listening");
  const address = s.address();
  assert.ok(address && typeof address !== "string");
  const url = "ws://127.0.0.1:" + address.port;
  const c = instance(register(remote, db("provider")), db("ctrl"));
  t.after(async () => {
    await c.close();
    for (const w of s.clients) w.terminate();
    s.close();
  });
  const launch = {
    computer: id,
    key: "same",
    program: { script: "echo tick >>counter;sleep .2;cat counter;exit 7" },
  };
  await assert.rejects(c.exec(launch), /offline/);
  await assert.rejects(connect(origin, url, randomBytes(32), AbortSignal.timeout(2000)));
  assert.equal(c.inspect(id).available, false);
  const attach = async () => {
    const stop = new AbortController();
    const session = connect(origin, url, key, stop.signal);
    for (let i = 0; !remote.online() && i < 250; i++) await sleep(5);
    assert.ok(remote.online());
    return async () => {
      stop.abort();
      await session;
      for (let i = 0; remote.online() && i < 250; i++) await sleep(5);
    };
  };
  let drop = await attach();
  const a = await c.exec(launch);
  await c.tick();
  await drop();
  assert.equal(c.inspect(id).available, false);
  await c.tick();
  drop = await attach();
  assert.equal((await untilDone(c, a.info.id)).info.exitCode, 7);
  assert.equal((await c.exec(launch)).info.id, a.info.id);
  const r = (await c.request({ kind: "output", id: a.info.id })) as ExecutionReport;
  assert.equal(Buffer.from(r.output[0].data, "base64").toString(), "tick\n");
  await checkReceipt(c, launch, a.info.id);
  const p = await c.exec({ computer: id, key: "stop", program: { argv: ["sleep", "10"] } });
  await c.tick();
  await c.request({ kind: "stop", id: p.info.id, key: "cancel" });
  assert.equal((await untilDone(c, p.info.id)).info.state, "cancelled");
  await drop();
});
