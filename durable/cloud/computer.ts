// One Process owner for this pilot. The stored queue, grant, approved
// proposal and Process receipts survive both a viewer and a Worker restart.
import { ComputerPool } from "../compute/pool.ts";
import { resolveEnvironment } from "../compute/environment.ts";
import { SpriteRuntime } from "../compute/sprites/runtime.ts";
import { Processes } from "../processes/index.ts";
import { execution, filesOnly, selection } from "../native/selection.ts";
import { connect } from "./socket.ts";
import { sample, type Copies } from "./checkout.ts";
import { database } from "./database.ts";
import type { Limits } from "./budget.ts";
import { transfer } from "./transfer.ts";

const plan = resolveEnvironment({
  tree: sample,
  environment: { id: "linux", version: "1", setup: "test -x /bin/bash && test -x /usr/bin/python3" },
});
const computer = "sprite";
const profile = {
  id: "small",
  trust: "private",
  requires: { os: "linux", tools: ["bash", "python3"] },
  maxCpus: 1,
  maxMemoryMiB: 1024,
};
const options = execution(filesOnly("files", sample, "Pilot sample"), plan.environment, profile.id, [
  computer,
]);
export const offer = { options, defaults: selection(options[0]) };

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
    placement: {
      computer: {
        id: computer,
        lifetime: "managed",
        capabilities: { os: "linux", arch: "amd64", tools: ["bash", "python3"] },
      },
      tree: sample,
      environment: plan.environment,
      profile,
    },
    access: { endpoint: { loopbackPort: port }, organization: "local", token },
  });
  const pool = new ComputerPool({
    db,
    externalClock: true,
    budgetMicros: limits.pool * 10_000,
    computers: [{ provider, online: () => true, price: { simulated: true, runMicros, warmMinuteMicros: 0 } }],
  });
  return new Processes({
    pool,
    pollMs: 0,
    resources: () => offer,
    async select(_caller, r) {
      if (
        r.home ||
        (r.tree && r.tree !== sample) ||
        r.directory ||
        (r.computer && r.computer !== computer) ||
        (r.environment && r.environment !== plan.environment.id) ||
        (r.compute && r.compute !== profile.id) ||
        (r.tree && r.compute === null)
      )
        return null;
      return {
        ...offer.defaults,
        ...(r.computer ? { computer } : {}),
        atRevision: (await copies.current()).revision,
      };
    },
    policy: (_caller, revision) => ({
      resolve: () =>
        revision === undefined
          ? null
          : {
              tree: sample,
              grant,
              revision,
              profile,
              environment: plan.environment,
              maxCostMicros: runMicros,
            },
      current: (op) => op.target.grant === grant && op.target.tree === sample,
    }),
  });
}
