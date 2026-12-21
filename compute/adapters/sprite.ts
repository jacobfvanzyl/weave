// Bind only an existing, owner-limited reusable machine. The caller can
// inspect this descriptor offline. Authority is verified again before wake.
import type { Registration } from "../contract/machine.ts";
import type { Database } from "../engine/database.ts";
import type { Connector } from "../engine/sprites/api.ts";
import { assignment, endpoint, lifetime, verifyScope, type Assignment } from "../engine/sprites/assigned.ts";
import { SpriteRuntime } from "../engine/sprites/runtime.ts";

export type SpriteOptions = {
  id: string;
  grant: Assignment;
  connect: Connector;
  db: Database;
  online: () => boolean;
  directories?: boolean;
};
export function sprite({ id, grant, connect, db, online, directories = false }: SpriteOptions): Registration {
  const slot = assignment.parse(grant);
  const { machine, organization, token } = slot;
  if (!machine.reusable) throw Error("A reusable assignment is required");
  const identity = "sprite:" + organization + ":" + machine.id;
  db.exec("CREATE TABLE IF NOT EXISTS sprite_scratch(installation TEXT PRIMARY KEY, folder TEXT UNIQUE)");
  db.prepare("INSERT OR IGNORE INTO sprite_scratch VALUES(?,?)").run(identity, crypto.randomUUID());
  const scratch = String(
    db.prepare("SELECT folder FROM sprite_scratch WHERE installation=?").get(identity)!.folder,
  );
  return {
    db,
    online,
    description: {
      id,
      identity,
      capabilities: { os: "linux", arch: "amd64", tools: [] },
      lifetime: "managed",
      terminal: true,
      directories,
      wake: "on-demand",
      maxRuntimeMs: lifetime,
      price: {
        metered: "USD",
        runMicros: 0,
        warmMinuteMicros: 0,
        monthlyLimitMicros: machine.spendCents * 10_000,
      },
    },
    open: ({ replica: _, ...options }, hooks) =>
      new SpriteRuntime({
        ...options,
        access: { organization, token, endpoint },
        connect,
        scratch,
        assigned: machine,
        maxRuntimeMs: lifetime,
        removed() {
          throw Error("Unexpected removal");
        },
        direct: {
          ...hooks,
          async confirm() {
            if (!online()) throw Error("Offline");
            await verifyScope(slot);
            if (!online()) throw Error("Access revoked");
          },
        },
      }),
  };
}
