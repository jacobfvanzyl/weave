import { checkReceipt } from "./support.ts";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { BoatMachine, register, type ExecutionReport } from "../index.ts";
import { instance, sandbox, untilDone } from "./support.ts";
const computer = "sandbox";
const sandboxId = "bx_23456789";
const commandId = "cmd_42";
const run = { computer, key: "once", program: { argv: ["printf", "%s", "'&&$var"] } };
async function fixture(t: TestContext, mode: "stream" | "lost" | "history" | "expired" | "stop" | "unknown") {
  const { db } = sandbox(t);
  const calls = { starts: 0, stop: 0, history: 0, reads: 0 };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://localhost");
    assert.equal(req.headers.authorization, "Bearer synthetic");
    const path = url.pathname.replace("/api/v1/sandboxes/" + sandboxId, "");
    const json = (x: object) => res.end(JSON.stringify({ ok: true, ...x }));
    const command = {
      sandboxId,
      commandId,
      processId: 17,
      mode: "detached",
      status: calls.stop ? "killed" : "exited",
      exitCode: calls.stop ? null : 7,
      stdoutBytes: calls.stop ? 0 : 4,
      stderrBytes: 0,
      outputTruncated: false,
    };
    if (req.method === "POST") {
      assert.equal(path, "/commands");
      calls.starts++;
      let text = "";
      for await (const chunk of req) text += chunk;
      const body = JSON.parse(text);
      assert.equal(body.detached, true);
      assert.equal(body.cwd, "private");
      assert.equal(body.timeoutSeconds <= 600, true);
      assert.equal(body.command, "exec 'printf' '%s' ''\\''&&$var'");
      if (mode === "unknown") {
        res.destroy();
        return;
      }
      json({
        type: "command.started",
        success: true,
        processId: 17,
        pid: 102,
        commandId,
        command: body.command,
        startedAt: new Date().toISOString(),
      });
    } else if (req.method === "DELETE") {
      assert.equal(path, "/commands/17");
      calls.stop++;
      json({
        type: "command.stopped",
        processId: 17,
        running: false,
        signaled: true,
        command: { ...command, status: "killed", exitCode: null },
      });
    } else if (path === "/commands/17/stream") {
      calls.reads++;
      if (mode === "expired" || mode === "history" || mode === "lost" || calls.stop) {
        res.writeHead(404);
        res.end();
        return;
      }
      const out = Number(url.searchParams.get("stdoutOffset")),
        err = Number(url.searchParams.get("stderrOffset"));
      const data: object[] = [{ type: "attached", processId: 17, stdoutOffset: out, stderrOffset: err }];
      if (mode === "stream") {
        if (!out)
          data.push(
            { type: "stdout", data: "π", nextOffset: 2 },
            { type: "stderr", data: "E", nextOffset: 1 },
            { type: "reconnect", stdoutOffset: 2, stderrOffset: 1 },
          );
        else {
          assert.deepEqual([out, err], [2, 1]);
          data.push(
            { type: "stdout", data: "ok", nextOffset: 4 },
            { type: "exit", status: "exited", exitCode: 7, stdoutOffset: 4, stderrOffset: 1 },
          );
        }
      }
      const b = Buffer.from(data.map((o) => JSON.stringify(o) + "\n").join(""));
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.write(b.subarray(0, 6));
      res.end(b.subarray(6));
    } else if (path === "/command-history/" + commandId) {
      calls.history++;
      if (mode === "lost") {
        res.writeHead(410);
        res.end();
        return;
      }
      json({ type: "command.info", command });
    } else {
      assert.equal(path, "/command-history/" + commandId + "/logs");
      if (mode === "expired") {
        res.writeHead(410);
        res.end();
        return;
      }
      json({
        type: "command.logs",
        commandId,
        offset: 1,
        nextOffset: 4,
        encoding: "base64",
        data: Buffer.from("ABC").toString("base64"),
        stream: "stdout",
        done: true,
      });
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const open = () =>
    instance(
      register(
        new BoatMachine({
          sandbox: sandboxId,
          id: computer,
          runMicros: 300,
          loopbackPort: addr.port,
          directory: "private",
          token: () => "synthetic",
          available: () => true,
        }),
        db("machine"),
      ),
      db("pool"),
    );
  return { calls, open };
}
for (const mode of ["stream", "unknown", "expired", "history", "lost", "stop"] as const)
  test("Boat over HTTP · " + mode, async (t) => {
    const { calls, open } = await fixture(t, mode);
    let c = open();
    assert.equal(c.inspect(computer).terminal, false);
    await assert.rejects(c.exec({ ...run, program: { ...run.program, pty: true } }));
    await assert.rejects(c.exec({ ...run, work: { kind: "directory", reference: "input" } }));
    assert.equal(calls.starts, 0);
    const {
      info: { id },
    } = await c.exec(run);
    await c.tick();
    await c.close();
    c = open();
    if (mode === "stop") await c.request({ kind: "stop", id, key: "stop" });
    const result = await untilDone(c, id);
    assert.equal(
      result.info.state,
      mode === "lost" || mode === "unknown" ? "unknown" : mode === "stop" ? "cancelled" : "failed",
    );
    assert.equal((await c.exec(run)).info.id, id);
    if (mode === "stream") await checkReceipt(c, run, id);
    assert.equal(calls.starts, 1);
    assert.equal(calls.stop, mode === "stop" ? 1 : 0);
    const r = (await c.request({ kind: "output", id })) as ExecutionReport;
    if (["expired", "history", "lost"].includes(mode)) assert.ok(r.gap);
    if (mode === "stream" || mode === "history") {
      const log = Buffer.concat(r.output.map((x) => Buffer.from(x.data, "base64"))).toString();
      assert.equal(log, mode === "stream" ? "πEok" : "ABC");
      assert.equal(result.info.exitCode, 7);
    }
    await c.close();
  });
