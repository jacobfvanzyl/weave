// One Process owner for this pilot. The stored queue, grant, approved
// proposal and Process receipts survive both a viewer and a Worker restart.
import { ComputerPool } from "../../compute/engine/pool.ts";
import { linux } from "./linux.ts";
import { SpriteRuntime } from "../../compute/engine/sprites/runtime.ts";
import { connect } from "./socket.ts";
import { sample, type Copies } from "./checkout.ts";
import { database } from "../../compute/cloud.ts";
import type { Limits } from "./budget.ts";
import { transfer } from "./transfer.ts";

const { plan, placement, offer, processes } = linux(sample, "Pilot sample", "sprite");
export { offer };

export function fleet(
  storage: DurableObjectStorage,
  copies: Copies,
  port: number,
  token: string,
  limitToken: string,
  limits: Limits,
) {
  const grant = `weave-local-synthetic-sprite-2-${limits.pool}-${limits.perRun}`;
  const runMicros = limits.perRun * 10_000;
  const db = database(storage);
  const provider = new SpriteRuntime({
    db,
    plan,
    connect,
    maxRuntimeMs: 3600000,
    spend: { cents: limits.perRun, token: limitToken },
    transfer: transfer(db, copies),
    placement,
    access: { endpoint: { loopbackPort: port }, organization: "local", token },
  });
  const pool = new ComputerPool({
    db,
    externalClock: true,
    budgetMicros: limits.pool * 10_000,
    computers: [{ provider, online: () => true, price: { simulated: true, runMicros, warmMinuteMicros: 0 } }],
  });
  return processes(pool, copies, grant, runMicros);
}
