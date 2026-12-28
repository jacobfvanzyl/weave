import { DurableObject } from "cloudflare:workers";
import { materialize, outputs, workloads, type Step } from "./workload.ts";

type Env = { PILOT_KEY: string; EXPIRES: string; BOXES: DurableObjectNamespace<Pilot> };
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const fail = (status = 409) => new Response(null, { status });
const image = "cloudflare/debian-trixie";
const ttl = 120_000;
const text = new TextDecoder();
const root = "/tmp/wve381";
const user = "1000:1000";

export class Pilot extends DurableObject<Env> {
  get engine(): Container {
    return this.ctx.container!;
  }
  private busy = false;
  async fetch(request: Request) {
    if (this.busy) return fail();
    this.busy = true;
    try {
      return await this.handle(request);
    } finally {
      this.busy = false;
    }
  }
  private async handle(request: Request) {
    const [, , instance, action, id] = new URL(request.url).pathname.split("/");
    const c = this.engine,
      store = this.ctx.storage;
    const owner = await store.get<string>("owner");
    if (owner && owner !== instance) return fail();
    const retired = (await store.get<string[]>("retired")) ?? [];
    if (retired.includes(instance))
      return action === "status" || action === "stop" ? Response.json({ running: false }) : fail();
    if (c.running) await c.setInactivityTimeout(ttl);
    if (action === "stop") {
      if (c.running && !owner) return fail();
      if (c.running) await c.destroy();
      if (c.running || (await c.inspect())) return fail();
      if (owner) {
        // Retire this generation so a late start cannot reacquire it.
        await store.transaction(async (tx) => {
          const keys = Array.from((await tx.list()).keys());
          await tx.delete(keys);
          await tx.put("retired", [...retired, instance]);
        });
      }
      return Response.json({ running: false });
    }
    if (action === "status") return Response.json({ running: !!owner && c.running });
    if (action === "start" && !owner && !c.running) {
      if (retired.length >= 4) return fail(429);
      await store.put("owner", instance);
      c.start({ image, entrypoint: ["sleep", "infinity"], enableInternet: false, instance: "standard-1" });
      await c.setInactivityTimeout(ttl);
      const init = await c.exec(["mkdir", "-m", "700", root], { user });
      if ((await init.output()).exitCode) return fail();
      await store.put("ready", true);
    }
    if (instance !== (await store.get("owner")) || !(await store.get("ready"))) return fail();
    if (action === "start") return Response.json({ running: c.running });
    if (!id || !uuid.test(id)) return fail(400);
    const old = await store.get<{ result?: unknown }>(id);
    if (action === "lookup") return old?.result ? Response.json(old.result) : fail(404);
    if (old || !c.running || !Object.hasOwn(workloads, action) || !request.body) return fail();
    const step = action as Step;
    if (await store.get(step)) return fail();
    await store.put({ [id]: {}, [step]: id });
    const options = { cwd: root, user, env: { HOME: root }, signal: AbortSignal.timeout(30_000) };
    const prepare = await c.exec(["node", "-e", materialize], { ...options, stdin: request.body });
    const checked = await prepare.output();
    if (checked.exitCode) return fail(422);
    const before = Date.now();
    const process = await c.exec(["/bin/bash", "--noprofile", "--norc", "-c", workloads[step]], options);
    const dispatchMs = Date.now() - before;
    const out = await process.output();
    const file = await (await c.exec(["cat", outputs[step]], options)).output();
    const result = {
      id,
      step,
      dispatchMs,
      code: out.exitCode,
      stdout: text.decode(out.stdout),
      value: file.exitCode ? null : text.decode(file.stdout),
    };
    await store.put(id, { result });
    return Response.json(result);
  }
}

export default {
  async fetch(req: Request, env: Env) {
    const path = new URL(req.url).pathname;
    const [, slot, instance, action, id, extra] = path.split("/");
    if (
      req.method !== "POST" ||
      !/^[a-f0-9]{64}$/.test(env.PILOT_KEY) ||
      req.headers.get("Authorization") !== "Bearer " + env.PILOT_KEY ||
      !["a", "b"].includes(slot) ||
      !uuid.test(instance) ||
      extra !== undefined ||
      !["start", "status", "stop", "lookup", "cold", "warm", "recover"].includes(action) ||
      (id !== undefined && !uuid.test(id))
    )
      return fail(404);
    if (!(Date.now() < Number(env.EXPIRES)) && !["stop", "status", "lookup"].includes(action))
      return fail(410);
    if (
      req.body &&
      (!req.headers.has("content-length") || Number(req.headers.get("content-length")) > 4 * 1024 * 1024)
    )
      return fail(413);
    const stub = env.BOXES.getByName(slot);
    return stub.fetch(new Request("https://pilot.invalid" + path, { method: "POST", body: req.body }));
  },
} satisfies ExportedHandler<Env>;
