import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, statSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { fauxProvider, fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { open } from "./native-client.ts";
import { configure } from "../native/model.ts";
import { privateLogin, subscription } from "../platform/subscription.ts";

test("Pi uses one dedicated per-install subscription, refreshes once and never looks for an ambient key", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "subscription-"));
  let saved = privateLogin(home);
  t.after(async () => {
    await saved.close();
    rmSync(home, { recursive: true, force: true });
  });
  assert.equal(statSync(join(home, "subscription.sqlite")).mode & 0o077, 0);
  let refreshes = 0;
  const provider = openaiCodexProvider();
  const oauth = provider.auth.oauth!;
  const replies = fauxProvider();
  replies.setResponses([() => fauxAssistantMessage("signed in")]);
  let used = false;
  const fake = {
    ...provider,
    streamSimple(...args: Parameters<typeof provider.streamSimple>) {
      used = args[2]?.apiKey === "fresh-2" && args[2].maxTokens === 4096;
      return replies.provider.streamSimple(...args);
    },
    auth: {
      oauth: {
        ...oauth,
        async login(...[ui]: Parameters<typeof oauth.login>) {
          assert.equal(
            await ui.prompt({
              type: "select",
              message: "Pick",
              options: [{ id: "device_code", label: "Device" }],
            }),
            "device_code",
          );
          ui.notify({
            type: "device_code",
            verificationUri: "https://auth.openai.com/codex/device",
            userCode: "TEST-ONLY",
          });
          return { type: "oauth" as const, access: "expired-1", refresh: "first", expires: 1 };
        },
        async refresh(...[c]: Parameters<typeof oauth.refresh>) {
          assert.equal(c.refresh, "first");
          refreshes++;
          return { ...c, access: "fresh-2", refresh: "second", expires: Date.now() + 3_600_000 };
        },
        async toAuth(...[c]: Parameters<typeof oauth.toAuth>) {
          return { apiKey: c.access };
        },
      },
    },
  };
  const account = subscription(saved.credentials, fake);
  const grant = account.grant();
  assert.equal(saved.configured(), false);
  const resolve = async (current: typeof grant) =>
    (
      await configure(current, "local")
        .install(async () => ({}))
        .getAuth("openai-codex")
    )?.auth.apiKey;
  assert.equal(await resolve(grant), undefined);
  assert.throws(() => configure({ ...grant, apiKey: "static" }, "local"));
  assert.throws(() => configure(grant, "worker"));
  assert.throws(() => configure({ ...grant, subscription: undefined }, "local"));
  assert.throws(() => configure({ ...grant, settings: { ...grant.settings, billing: "api" } }, "local"));
  await account.login((url, code) => {
    assert.equal(url, "https://auth.openai.com/codex/device");
    assert.equal(code, "TEST-ONLY");
  });
  assert.equal(saved.configured(), true);
  assert.deepEqual(
    await Promise.all(Array.from({ length: 8 }, () => resolve(grant))),
    Array(8).fill("fresh-2"),
  );
  assert.equal(refreshes, 1);
  const c = await open(t, undefined, grant);
  await c.submit("login", "hello");
  assert.equal((await c.wait("turnEnded")).outcome.kind, "completed");
  assert.ok(used);
  assert.doesNotMatch(JSON.stringify(configure(grant, "local").binding), /fresh-2|expired-1|second/);
  await saved.close();
  saved = privateLogin(home);
  const again = subscription(saved.credentials, fake).grant();
  assert.equal(await resolve(again), "fresh-2");
  await assert.rejects(
    saved.credentials.modify("openai-codex", async () => ({ type: "api_key", key: "wrong" })),
  );
  assert.equal(await resolve(again), "fresh-2");
  await saved.credentials.delete("openai-codex");
  assert.equal(await resolve(again), undefined);
  assert.equal(saved.configured(), false);
  chmodSync(home, 0o755);
  assert.throws(() => privateLogin(home), /private/);
});
