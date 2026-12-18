import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { join } from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { build } from "esbuild";
import { sprites, clean } from "./sprites.ts";
import type { Reply } from "./subscription.ts";
import { stage } from "./runtime.ts";

async function client(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "weave-app-client-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const app = join(import.meta.dirname, "../../../app");
  const outfile = join(dir, "pilot.mjs");
  await build({
    entryPoints: [join(app, "src/host/testing/cloud-pilot.ts")],
    outfile,
    format: "esm",
    platform: "node",
    bundle: true,
    define: { "import.meta.env.DEV": "false" },
    tsconfig: join(app, "tsconfig.json"),
    alias: {
      "@": join(app, "src"),
      "@ag-ui/core/schemas": join(app, "node_modules/@ag-ui/core/dist/schemas.mjs"),
    },
  });
  return (await import(outfile)).exercise;
}

test(
  "MacBook to iPad to an offline Bot, using the paired app stores with no Hosts",
  { timeout: 60000 },
  async (t) => {
    const exercise = await client(t);
    const previous = await stage(t);
    const { p, usage, state, token } = await sprites(t);
    const devices = async () =>
      (await p.operator<{ devices: { id: string; connections: number }[] }>("devices/list")).devices;
    const script: Reply[] = [
      {
        call_id: "edit",
        name: "weave_edit",
        arguments: JSON.stringify({ path: "src/main.txt", text: "staged input\n" }),
      },
      "Saved.",
      { call_id: "run", name: "weave_shell", arguments: JSON.stringify({ command: clean }) },
      "Published.",
      { call_id: "read", name: "weave_read", arguments: JSON.stringify({ path: "result" }) },
      "Verified result.",
      "All done.",
    ];
    usage.reply = () => {
      const next = script.shift();
      assert.ok(next, "unexpected extra model call");
      return next;
    };
    assert.equal((await p.post("devices/offer", {}, "unknown")).status, 404);
    await exercise({
      previous: { offer: previous.offer },
      offer: p.offer,
      restart: p.restart,
      noCompute() {
        assert.equal(state.calls, 0);
      },
      async wake() {
        await t.waitFor(async () =>
          assert.deepEqual(
            (await devices()).map((d) => d.connections),
            [0, 0],
          ),
        );
        assert.equal(script.length, 1);
        await t.waitFor(() => assert.equal(script.length, 0), { interval: 50, timeout: 8000 });
        assert.deepEqual(
          (await devices()).map((d) => d.connections),
          [0, 0],
        );
      },
      async retire() {
        for (const d of await devices()) await p.operator("devices/revoke", { deviceId: d.id });
        await p.operator("model/revoke");
        await p.restart();
        assert.deepEqual(await devices(), []);
        assert.deepEqual(await p.operator("model/status"), {
          configured: false,
          signingIn: false,
          inference: "enabled",
        });
      },
    });
    assert.deepEqual(usage.rejected, []);
    assert.equal(usage.signIn, 1);
    assert.equal(usage.requests.length, 7);
    assert.deepEqual(usage.requests[5].input.at(-1), {
      type: "function_call_output",
      call_id: "read",
      output: "Revision 3\nBytes 0..9 of 9\ncomplete\n",
    });
    assert.doesNotMatch(JSON.stringify(usage.requests.slice(0, 2)), /Inspect the outcome/);
    for (const request of usage.requests.slice(2, 6))
      assert.match(JSON.stringify(request), /Inspect the outcome/);
    assert.doesNotMatch(JSON.stringify(usage.requests[6]), /Inspect the outcome/);
    assert.match(JSON.stringify(usage.requests[6]), /Only give the summary/);
    assert.ok(!JSON.stringify(usage.requests).includes(token));
    assert.deepEqual(state.failures, []);
    assert.deepEqual(state.commands, [clean]);
    assert.equal(state.creates, 1);
    assert.equal(state.deletes, 1);
  },
);
