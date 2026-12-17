import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ComputerPool, type Offer, type Policy } from "../compute/pool.ts";
import type { Operation, Service } from "../native/types.ts";
import { localSprites, request, until } from "./local-sprites.ts";

const { tree, directory, environment, profile } = request;
export const selection = {
  key: "one",
  tree,
  directory,
  environment: environment.id,
  home: "a",
  compute: "default",
  name: "weave_shell",
  args: { command: "printf pool" },
};

export function operation(
  service: Service,
  key = "one",
  command = "printf pool",
  context = selection,
): Operation {
  const args = { command };
  const target = service.resolve({ ...context, key, args });
  assert.ok(target);
  return {
    key,
    callId: key,
    task: 1 as Operation["task"],
    service: "compute",
    name: "weave_shell",
    args,
    target,
  };
}

export async function fixture(t: TestContext, id = request.computer) {
  const sprite = await localSprites(t, 60000, undefined, id);
  const { state } = sprite;
  const flags = { online: true, active: true, revision: request.revision, warmMs: 0, maxCostMicros: 0 };
  const price = { runMicros: 0, warmMinuteMicros: 0 };
  const offer = { provider: sprite.provider, price, online: () => flags.online };
  const policy: Policy = {
    resolve: () => ({
      tree,
      environment,
      profile,
      grant: "original",
      revision: flags.revision,
      warmMs: flags.warmMs,
      maxCostMicros: flags.maxCostMicros,
    }),
    current: (op) => flags.active && op.target.grant === "original",
  };
  const exit = async (service: Service, op: Operation, code = 0) => {
    state.socket!.send(Buffer.from([3, code]));
    await until(async () => (await service.reconcile!(op))?.state === "publish");
  };
  async function restart() {
    offer.provider = await sprite.restart();
  }
  return {
    state,
    flags,
    price,
    offer,
    policy,
    exit,
    restart,
    get db() {
      return sprite.db;
    },
  };
}

export function controller(
  t: TestContext,
  computers: Offer[],
  budgetMicros = 0,
  maxWarmMs = 0,
  queueMs = 60000,
) {
  const dir = mkdtempSync(join(tmpdir(), "weave-pool-"));
  const file = join(dir, "queue.db");
  let time = 1000;
  let db = new DatabaseSync(file);
  const create = () => new ComputerPool({ db, computers, budgetMicros, maxWarmMs, queueMs, now: () => time });
  let pool = create();
  t.after(async () => {
    await pool.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    get pool() {
      return pool;
    },
    get db() {
      return db;
    },
    advance: (ms: number) => {
      time += ms;
    },
    async restart() {
      await pool.close();
      db.close();
      db = new DatabaseSync(file);
      pool = create();
    },
  };
}
