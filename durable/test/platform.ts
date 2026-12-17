import assert from "node:assert/strict";
import { type TestContext } from "node:test";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { capabilities } from "../native/templates.ts";
import { fixtures, grant } from "../native/fixture.ts";
import { platformStore } from "../platform/store.ts";
import { applications, type Install, type Resources } from "../platform/applications.ts";
import { runtime, type RuntimeConfig } from "../platform/runtime.ts";
import { serveNative } from "../platform/bridge.ts";
import { gateway } from "../ag-ui/gateway.ts";
import { dispatcher } from "../ag-ui/channel.ts";
import { weave } from "../ag-ui/sdk.ts";

const binary = process.env.WEAVE_TEST_DISPATCHER;
export const live = { skip: !binary, timeout: 45000 };
export const review = {
  instructions: "Review the selected files",
  provider: "faux",
  modelId: "faux-1",
  requests: 4,
  tokens: 1024,
  tools: ["weave_ask", "weave_read", "weave_edit", "weave_api", "weave_shell"],
  environment: "test",
  compute: "small",
};
export function spec(id = "reviewer"): Install {
  return {
    id,
    budget: { threads: 6, requests: 20, tokens: 10000 },
    bindings: [
      {
        name: "review",
        template: "review@1",
        tree: "a",
        compute: "small",
        environment: "test",
        actions: ["create", "read", "submit", "question"],
        tools: review.tools,
        children: true,
      },
    ],
  };
}
export async function until<T>(check: () => Promise<T | undefined | false>): Promise<T> {
  for (let i = 0; i < 180; i++) {
    const value = await check();
    if (value) return value;
    await delay(20);
  }
  throw Error("Condition timed out");
}

export async function platform(
  t: TestContext,
  options: {
    services?: RuntimeConfig["services"];
    model?: RuntimeConfig["grant"];
    resources?: Resources;
    definition?: typeof review;
  } = {},
) {
  const home = await mkdtemp(join(tmpdir(), "wvp-"));
  const socket = join(home, "dispatcher.sock");
  const link = {
    threadId: "wt-" + randomBytes(16).toString("base64url"),
    clientSecret: randomBytes(32).toString("base64url"),
    port: 0,
  };
  const failures: string[] = [];
  const open = async () => {
    const store = platformStore(
      home,
      capabilities(grant().settings, review.tools, {
        environment: review.environment,
        compute: review.compute,
      }),
    );
    const apps = applications(store, options.resources ?? ((b) => ["a", "b"].includes(b.tree ?? "")));
    const pi = runtime({
      store,
      apps,
      grant: options.model ?? (() => grant()),
      resources: { compute: "small", environment: "test" },
      services: options.services ?? (() => fixtures),
      failure: (id) => failures.push(id),
    });
    await pi.recover();
    const native = await serveNative(pi, link);
    const http = gateway(dispatcher(socket), apps.authorize, apps.create, pi.client);
    http.listen(0, "127.0.0.1");
    await once(http, "listening");
    const address = http.address();
    assert.ok(address && typeof address === "object");
    const origin = "http://127.0.0.1:" + address.port;
    return {
      store,
      apps,
      origin,
      config: native.config,
      async close() {
        http.closeAllConnections();
        http.close();
        await native.close();
        await pi.close();
        store.close();
      },
    };
  };
  let state = await open();
  link.port = Number(new URL(state.config.origin).port);
  const env = { PATH: process.env.PATH, HOME: home, SHELL: "/bin/sh", WEAVE_DISPATCHER_DIR: home };
  await writeFile(join(home, "durable.json"), JSON.stringify(state.config), { mode: 0o600 });
  const proc = spawn(binary!, ["dispatcher", "run", "--listen", "127.0.0.1:0", "--url", "ws://127.0.0.1:1"], {
    env,
    stdio: "ignore",
  });
  t.after(async () => {
    if (proc.exitCode === null && proc.signalCode === null) {
      proc.kill();
      await once(proc, "exit");
    }
    await state.close();
    await rm(home, { recursive: true, force: true });
    assert.deepEqual(failures, []);
  });
  await until(() =>
    access(socket).then(
      () => true,
      () => false,
    ),
  );
  const run = async (...args: string[]) =>
    (await promisify(execFile)(binary!, args, { env, timeout: 8000 })).stdout.trim();
  const cli = async (...args: string[]) => JSON.parse(await run(...args));
  const inspect = (id: string) => cli("thread", "inspect", id);
  await cli(
    "api",
    "call",
    "template.create",
    "--args",
    JSON.stringify({ name: "review", key: "v1", definition: options.definition ?? review }),
  );
  return {
    get state() {
      return state;
    },
    run,
    cli,
    inspect,
    sdk: (token: string) => weave({ origin: state.origin, token }),
    async restart() {
      await state.close();
      state = await open();
    },
    wait: (id: string, pending = false) =>
      until(async () => {
        const value = await inspect(id);
        return (
          (pending ? !!value.state.pending : !value.state.active && value.state.queued.length === 0) && value
        );
      }),
    async post(token: string, data: unknown, path = "/v1/ag-ui") {
      return fetch(state.origin + path, {
        method: "POST",
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        body: JSON.stringify(data),
      });
    },
  };
}
