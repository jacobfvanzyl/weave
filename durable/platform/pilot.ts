// Operator entry point. Both listeners are private loopback. The Dispatcher
// is the sole paired device entry and Applications use their own credentials.
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { gateway } from "../ag-ui/gateway.ts";
import { dispatcher } from "../ag-ui/channel.ts";
import { capabilities } from "../native/templates.ts";
import { catalog } from "../native/tools.ts";
import { processTools } from "../native/processes.ts";
import { applications, type Applications } from "./applications.ts";
import { manifests } from "./manifests.ts";
import { ownerControl } from "./owner.ts";
import { serveNative } from "./bridge.ts";
import type { ResourcesModule } from "./resources.ts";
import { viewer } from "./preview.ts";
import { displays } from "../native/publications.ts";
import { runtime } from "./runtime.ts";
import { platformStore, type Store } from "./store.ts";
import { privateLogin, subscription } from "./subscription.ts";

const port = z.coerce.number().int().min(1024).max(65535);
const config = z.strictObject({
  origin: z.string().regex(/^ws:\/\/127\.0\.0\.1:[1-9][0-9]{3,4}$/),
  threadId: z.string().regex(/^wt-[A-Za-z0-9_-]{22}$/),
  clientSecret: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  directory: z.literal(true),
  runtimeVersion: z.literal(2),
});
function privatePath(path: string, file = false) {
  const meta = lstatSync(path);
  if (
    (file ? !meta.isFile() || meta.nlink !== 1 || meta.size > 4096 : !meta.isDirectory()) ||
    meta.mode & 0o077 ||
    meta.uid !== process.getuid?.()
  )
    throw Error("Private path required");
  return realpathSync(path);
}
function configuration(home: string, init: boolean, selected?: string) {
  const file = join(home, "durable.json");
  if (init && !existsSync(file)) {
    if (existsSync(join(home, "platform"))) throw Error("Original private link missing");
    const record = config.parse({
      origin: "ws://127.0.0.1:" + port.parse(selected),
      threadId: "wt-" + randomBytes(16).toString("base64url"),
      clientSecret: randomBytes(32).toString("base64url"),
      directory: true,
      runtimeVersion: 2,
    });
    writeFileSync(file, JSON.stringify(record), { flag: "wx", mode: 0o600, flush: true });
  }
  const record = config.parse(JSON.parse(readFileSync(privatePath(file, true), "utf8")));
  const native = port.parse(new URL(record.origin).port);
  if (selected !== undefined && port.parse(selected) !== native) throw Error("Different private link");
  return { port: native, clientSecret: record.clientSecret, threadId: record.threadId };
}

async function start() {
  const [action, path, bin, socket, setting, ...rest] = process.argv.slice(2);
  const init = action === "init";
  if (
    !["init", "serve"].includes(action) ||
    !isAbsolute(path) ||
    !isAbsolute(bin) ||
    rest.length ||
    (init ? setting !== undefined : !isAbsolute(socket))
  )
    throw Error("Expected absolute pilot paths");
  if (init) mkdirSync(path, { recursive: true, mode: 0o700 });
  const home = privatePath(path);
  const lock = new DatabaseSync(join(home, "supervisor.sqlite"));
  const cleanup: Array<() => void | Promise<void>> = [() => lock.close()];
  async function close() {
    const failures = [];
    for (const release of cleanup.splice(0).reverse())
      try {
        await release();
      } catch (error) {
        failures.push(error);
      }
    if (failures.length) throw Error("Shutdown incomplete");
  }
  try {
    lock.exec("BEGIN EXCLUSIVE");
    const link = configuration(home, init, init ? socket : undefined);
    const module: ResourcesModule = await import(pathToFileURL(join(bin, "pilot.mjs")).href);
    let apps: Applications | undefined, store: Store | undefined;
    function personal(id: string) {
      const row = store?.directory.lookup(id);
      return !!(apps && row && !row.generation.startsWith("app/") && !apps.origin(id));
    }
    const owner = await module.open(join(home, "sample"), realpathSync(bin), personal, init);
    cleanup.push(() => owner.close());
    const login = privateLogin(join(home, "login"));
    cleanup.push(() => login.close());
    const model = subscription(login.credentials);
    const preview = viewer(bin);
    const services = { ...owner.services(), preview };
    const tools = catalog({
      ...services,
      displays: displays(services),
      processes: processTools(owner.processes, "catalog"),
    }).map((t) => t.name);
    const root = join(home, "platform");
    if (!init && !existsSync(join(root, "directory.sqlite"))) throw Error("Directory missing");
    store = platformStore(
      root,
      capabilities(model.grant().settings, ["weave_ask", "weave_wait_until", ...tools], owner.selection),
    );
    cleanup.push(() => store!.close());
    apps = applications(store, owner.accept);
    if (init) {
      await close();
      console.log("Weave pilot ready. Install the private durable.json with the Dispatcher.");
      return;
    }
    const pi = runtime({
      store,
      apps,
      resources: owner.selection,
      grant: model.grant,
      processes: owner.processes,
      services: (_, scope) => () => ({ ...owner.services(scope), ...(!scope ? { preview } : {}) }),
      failure: () => console.error("Pi background task unavailable."),
    });
    cleanup.push(() => pi.close());
    await pi.recover();
    const native = await serveNative(pi, link);
    cleanup.push(() => native.close());
    cleanup.push(await ownerControl(home, manifests(store, apps)));
    const http = gateway(dispatcher(socket), apps.authorize, apps.create, pi.client);
    http.listen(port.parse(setting), "127.0.0.1");
    await once(http, "listening");
    cleanup.push(() => {
      http.closeAllConnections();
      http.close();
    });
    console.log("Weave pilot ready. Private native and AG-UI listeners active.");
    await new Promise<void>((resolve) => {
      process.once("SIGINT", () => resolve());
      process.once("SIGTERM", () => resolve());
    });
  } finally {
    await close();
  }
}
process.umask(0o077);
// Never forward input, provider errors, user content or config into the journal.
process.on("uncaughtException", () => {
  console.error("Weave pilot stopped unexpectedly.");
  process.exit(1);
});
start().catch(() => {
  console.error("Weave pilot unavailable. Check installation, ports and private state.");
  process.exitCode = 1;
});
