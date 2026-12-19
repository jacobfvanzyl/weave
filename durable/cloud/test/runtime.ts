import { once } from "node:events";
import { createServer } from "node:net";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import type { TestContext } from "node:test";
import { build } from "esbuild";
import { Miniflare, Response, type MiniflareWorkerConfig } from "miniflare";

export async function compile(entry: string) {
  if (entry === "production") {
    const { readFile } = await import("node:fs/promises");
    return readFile(join(import.meta.dirname, "../../../cloud/dist/worker.mjs"), "utf8");
  }
  if (entry === "with-pando") {
    const { readFile } = await import("node:fs/promises");
    return readFile(join(import.meta.dirname, "../../../pandofs/dist/cloud.mjs"), "utf8");
  }
  const bundle = await build({
    entryPoints: [join(import.meta.dirname, entry)],
    format: "esm",
    external: ["cloudflare:*", "node:*"],
    bundle: true,
    platform: "neutral",
    conditions: ["workerd", "worker", "browser"],
    write: false,
  });
  return bundle.outputFiles[0].text;
}

async function localPort() {
  const socket = createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  const address = socket.address();
  socket.close();
  await once(socket, "close");
  if (!address || typeof address === "string") throw Error();
  return address.port;
}

export async function pilot(
  dir: string,
  entry = "fixture.ts",
  configure: (c: MiniflareWorkerConfig, dev: import("miniflare").DevConfig) => void = () => {},
) {
  const port = await localPort();
  const origin = `http://127.0.0.1:${port}`;
  const secret = randomBytes(32).toString("base64url");
  const outbound: string[] = [];
  const name = "pilot";
  const config: MiniflareWorkerConfig = {
    name,
    compatibilityDate: "2026-10-23",
    manifest: {
      mainModule: "pilot.mjs",
      modulesRoot: import.meta.dirname,
      modules: { "pilot.mjs": { type: "esm", contents: await compile(entry) } },
    },
    env: {
      DISPATCHERS: { type: "durable-object", worker: name, exportName: "Dispatcher" },
      THREADS: { type: "durable-object", worker: name, exportName: "Authority" },
      PUBLIC_URL: { type: "text", value: origin },
      OWNER_KEY: { type: "text", value: secret },
    },
    exports: {
      Dispatcher: { type: "durable-object", storage: "sqlite" },
      Authority: { type: "durable-object", storage: "sqlite" },
    },
  };
  const dev: import("miniflare").DevConfig = {
    outboundService: {
      type: "fetcher",
      handler(request) {
        outbound.push(new URL(request.url).hostname);
        return new Response(null, { status: 403 });
      },
    },
  };
  configure(config, dev);
  const start = () =>
    new Miniflare({
      port,
      host: "127.0.0.1",
      workers: [{ config, dev }],
      resourcePersistencePath: dir,
      cf: false,
    });
  let mf = start();
  await mf.ready;
  async function post(path: string, params: unknown = {}, key = secret) {
    return fetch(origin + "/owner/" + path, {
      method: "POST",
      headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
      body: JSON.stringify(params),
      redirect: "error",
    });
  }
  async function operator<T>(path: string, params: unknown = {}) {
    const response = await post(path, params);
    if (!response.ok) throw Error(`Operator ${path} refused (${response.status})`);
    return (await response.json()) as T;
  }
  return {
    url: origin.replace("http:", "ws:"),
    origin,
    post,
    operator,
    outbound,
    offer: (name?: string) =>
      operator<{ code: string; url: string; expiresAt: number }>("devices/offer", { name }),
    async restart(advanceMs = 0) {
      await mf.dispose();
      // Change only this isolated Worker's wall clock. Leave device, test
      // runner, token contents and the persistent SQLite store untouched.
      if (advanceMs) {
        const module = config.manifest!.modules["pilot.mjs"];
        if (module.type !== "esm" || typeof module.contents !== "string" || !Number.isSafeInteger(advanceMs))
          throw Error("Expected a test clock and a bundled module");
        module.contents =
          `{const wall = Date.now; Date.now = () => wall() + ${advanceMs};}\n` + module.contents;
      }
      mf = start();
      await mf.ready;
    },
    get runtime() {
      return mf;
    },
    stop: () => mf.dispose(),
  };
}

export type Pilot = Awaited<ReturnType<typeof pilot>>;
export async function stage(
  t: TestContext,
  ...options: Parameters<typeof pilot> extends [string, ...infer T] ? T : never
) {
  const dir = await mkdtemp(join(tmpdir(), "weave-cloud-"));
  const p = await pilot(dir, ...options);
  t.after(async () => {
    await p.stop();
    await rm(dir, { recursive: true, force: true });
    if (p.outbound.length) throw Error("Unexpected external request");
  });
  return p;
}
