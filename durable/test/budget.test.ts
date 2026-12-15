import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { createModels } from "@earendil-works/pi-ai/models";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { limit } from "../storage.ts";

test("the Responses request uses only the explicit key and bounded output, including on a 503", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE turn(id,requests,tokens,spent); INSERT INTO turn VALUES ('test',1,327,0)");
  const models = createModels();
  models.setProvider(openaiProvider());
  const model = models.getModel("openai", "gpt-5-mini");
  limit(models, db, "test", "fake-model-key");
  assert.ok(model);
  const sent: Request[] = [];
  const request = () =>
    models.streamSimple(
      model,
      {
        messages: [{ role: "user", content: "hello", timestamp: 0 }],
      },
      {
        env: { OPENAI_API_KEY: "should-never-be-used" },
        fetch: async (url, options) => {
          sent.push(new Request(url, options));
          return new Response('{"error":{"message":"offline"}}', { status: 503 });
        },
      },
    );
  try {
    const result = await request().result();
    assert.equal(sent.length, 1, result.errorMessage);
    assert.equal(sent[0].headers.get("authorization"), "Bearer fake-model-key");
    assert.equal(((await sent[0].json()) as { max_output_tokens: number }).max_output_tokens, 327);
    assert.throws(request, /budget exhausted/);
    assert.equal(sent.length, 1);
  } finally {
    db.close();
  }
});

test("an agent cannot start on a subscription login or implicit budget", async () => {
  const { spawnSync } = await import("node:child_process");
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "weave-durable-key-"));
  const path = join(dir, "model.key");
  const start = (env: NodeJS.ProcessEnv) =>
    spawnSync(process.execPath, ["weave-durable.mjs"], { env, input: "", encoding: "utf8" });
  try {
    const env: NodeJS.ProcessEnv = { WEAVE_DURABLE_MODEL: "gpt-5-mini", OPENAI_API_KEY: "ambient" };
    assert.notEqual(start(env).status, 0);
    env.WEAVE_DURABLE_KEY_FILE = path;
    writeFileSync(path, "fake-key", { mode: 0o600 });
    assert.notEqual(start(env).status, 0);
    env.WEAVE_DURABLE_REQUESTS = "2";
    env.WEAVE_DURABLE_OUTPUT_TOKENS = "31";
    assert.notEqual(start(env).status, 0);
    env.WEAVE_DURABLE_OUTPUT_TOKENS = "32";
    const started = start(env);
    assert.equal(started.status, 0, started.stderr);
    assert.doesNotMatch(started.stderr + started.stdout, /fake-key/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
