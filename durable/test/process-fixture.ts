import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ProcessAction, ProcessInfo } from "../../protocol/thread/v2.ts";
import type { ProcessPort } from "../native/processes.ts";
import { NativeProcesses } from "../native/process-controller.ts";
import { ComputerPool, type Policy } from "../../compute/engine/pool.ts";
import { HostProvider } from "../../compute/engine/host.ts";
import { permanent, type Cleanup } from "./permanent.ts";
import { plain } from "./machine.ts";
import { replica } from "./environment-machine.ts";
import { execution, filesOnly } from "../../compute/engine/resources.ts";

export async function machineProcesses(t: Cleanup, pollMs = 25) {
  const host = permanent(t);
  const stop = await host.start();
  const { placement, connector, dir } = host;
  const { tree, environment, profile } = placement;
  const flags = { allowed: true, online: true };
  const policy: Policy = {
    resolve: () => ({ tree, environment, profile, grant: "grant-1", revision: 1 }),
    current: (op) => flags.allowed && op.target.grant === "grant-1",
  };
  function open() {
    const db = new DatabaseSync(join(dir, "pool.db"));
    const privateDB = new DatabaseSync(join(dir, "provider.db"));
    const provider = new HostProvider({ db: privateDB, placement, connector, plan: plain, replica });
    const pool = new ComputerPool({
      db,
      computers: [{ provider, price: { runMicros: 0, warmMinuteMicros: 0 }, online: () => flags.online }],
    });
    const processes = new NativeProcesses({
      pool,
      pollMs,
      policy: () => policy,
      select: () => ({ tree, compute: "default" }),
      resources: () => ({
        options: execution(filesOnly("fixture", tree, "Fixture"), environment, "default", [
          placement.computer.id,
        ]),
        defaults: { tree, compute: "default", environment: environment.id },
      }),
      canHandOff: (thread) => thread === second && flags.allowed,
    });
    const close = async () => {
      await processes.close();
      await pool.close();
      await provider.close();
      privateDB.close();
      db.close();
    };
    return { db, privateDB, provider, processes, close };
  }
  let current = open();
  t.after(() => current.close());
  const port: ProcessPort = {
    person: (action) => current.processes.person(action),
    agent: (id, action) => current.processes.agent(id, action),
  };
  return {
    ...host,
    stop,
    port,
    flags,
    get current() {
      return current;
    },
    async restart() {
      await current.close();
      current = open();
    },
  };
}

export const second = "wt-" + "b".repeat(22);
export async function start(port: Pick<ProcessPort, "person">, args: Omit<Extract<ProcessAction, { kind: "plan" }>, "kind">) {
  const plan = await port.person({ kind: "plan", ...args });
  assert.equal(plan.kind, "plan");
  const { id, approval } = plan;
  const result = await port.person({ kind: "start", id, approval });
  assert.equal(result.kind, "status");
  return id;
}
export async function info(port: Pick<ProcessPort, "person">, id: string): Promise<ProcessInfo> {
  const result = await port.person({ kind: "inspect", id });
  assert.equal(result.kind, "status");
  return result.process;
}
export async function logs(port: Pick<ProcessPort, "person">, id: string, cursor = 0, screen = false) {
  const result = await port.person({ kind: "logs", id, cursor, screen });
  assert.equal(result.kind, "logs");
  return {
    ...result,
    text: result.output.map((chunk) => Buffer.from(chunk.data, "base64").toString()).join(""),
  };
}
