// Cross the process boundary without Vitest's Worker module loader or Node compatibility.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { Miniflare } from "miniflare";

test("a queued follow-up, operation and approval outlive separate Workers runtimes", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "weave-thread-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bundle = await build({
    entryPoints: [join(import.meta.dirname, "probe.mjs")],
    format: "esm",
    external: ["cloudflare:*"],
    bundle: true,
    platform: "neutral",
    conditions: ["workerd", "worker", "browser"],
    write: false,
  });
  const config = {
    name: "probe",
    compatibilityDate: "2026-10-23",
    manifest: {
      mainModule: "probe.mjs",
      modulesRoot: import.meta.dirname,
      modules: { "probe.mjs": { type: "esm", contents: bundle.outputFiles[0].text } },
    },
    env: { THREADS: { type: "durable-object", worker: "probe", exportName: "ThreadProbe" } },
    exports: { ThreadProbe: { type: "durable-object", storage: "sqlite" } },
  };
  async function once(fn) {
    const runtime = new Miniflare({ workers: [{ config }], resourcePersistencePath: dir, cf: false });
    try {
      const threads = await runtime.getDurableObjectNamespace("THREADS");
      return await fn(threads.getByName("thread-restart"));
    } finally {
      await runtime.dispose();
    }
  }

  // Keep only plain data. Miniflare invalidates RPC proxies on disposal.
  const read = async (thread, after = 0) => JSON.parse(JSON.stringify(await thread.read(after)));

  const before = await once(async (thread) => {
    await thread.submit("turn-1", "build reboot");
    await thread.submit("turn-2", "follow-up");
    return read(thread);
  });
  const [operation] = before.pending;
  assert.equal(operation.name, "dispatcher__start_operation");
  assert.deepEqual(operation.args, { host: "h-linux", name: "build", key: "reboot" });
  // The target has a receipt, but the Dispatcher was offline when the job finished.
  const receipt = { host: "h-linux", key: "reboot", state: "succeeded", output: "Tests passed" };
  const question = await once(async (thread) => {
    assert.deepEqual((await read(thread)).pending, [operation]);
    // Discard the acknowledgement and restart before the Dispatcher retries delivery.
    await thread.complete(operation.task, receipt);
    const view = await read(thread, before.entries.at(-1).id);
    assert.equal(view.pending.length, 1);
    assert.equal(view.pending[0].name, "weave_ask");
    assert.equal(view.pending[0].args.question, "Tests passed. Approve release?");
    return view;
  });

  const after = await once(async (thread) => {
    assert.equal(await thread.complete(operation.task, receipt), "closed");
    assert.deepEqual(await read(thread, before.entries.at(-1).id), question);
    assert.equal(await thread.answer(question.pending[0].task, "approved"), "delivered");
    return read(thread, question.entries.at(-1).id);
  });
  const final = await once(async (thread) => {
    assert.equal(await thread.answer(question.pending[0].task, "late"), "closed");
    return read(thread);
  });
  assert.deepEqual(final.entries, [...before.entries, ...question.entries, ...after.entries]);
  assert.deepEqual(final.pending, []);
  assert.equal(final.wake.active, false);
  const history = final.entries.flatMap((entry) => entry.model ?? []).filter((m) => m.role !== "system");
  assert.deepEqual(
    history.map((m) =>
      typeof m.content === "string" ? m.content : (m.content[0].name ?? m.content[0].text),
    ),
    [
      "build reboot",
      "dispatcher__start_operation",
      "Tests passed",
      "weave_ask",
      "approved",
      "Received approved",
      "follow-up",
      "Echo follow-up",
    ],
  );
});
