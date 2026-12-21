// Bind only an existing, owner-limited reusable machine. The caller can
// inspect this descriptor offline. Authority is verified again before wake.
import type { Channel } from "./channel.ts";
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
  registerDirectory?: (channel: Channel, ownership: { uid: number; gid: number }) => void;
};
export function sprite({ id, grant, connect, db, online, registerDirectory }: SpriteOptions): Registration {
  const slot = assignment.parse(grant);
  const { machine, organization, token } = slot;
  if (!machine.reusable) throw Error("A reusable assignment is required");
  const identity = "sprite:" + organization + ":" + machine.id;
  db.exec("CREATE TABLE IF NOT EXISTS sprite_scratch(installation TEXT PRIMARY KEY, folder TEXT UNIQUE)");
  db.prepare("INSERT OR IGNORE INTO sprite_scratch VALUES(?,?)").run(identity, crypto.randomUUID());
  const scratch = String(
    db.prepare("SELECT folder FROM sprite_scratch WHERE installation=?").get(identity)!.folder,
  );
  let provider: SpriteRuntime;
  return {
    db,
    online,
    description: {
      id,
      identity,
      capabilities: { os: "linux", arch: "amd64", tools: [] },
      lifetime: "managed",
      terminal: true,
      directories: !!registerDirectory,
      wake: "on-demand",
      maxRuntimeMs: lifetime,
      price: {
        metered: "USD",
        runMicros: 0,
        warmMinuteMicros: 0,
        monthlyLimitMicros: machine.spendCents * 10_000,
      },
    },
    resumeFiles: (key, op) => provider.resumeFiles(key, op),
    open: ({ replica: _, ...options }, hooks) => {
      provider = new SpriteRuntime({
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
      });
      registerDirectory?.(
        (ref, incoming, current) => provider.directory(ref, incoming, () => current() && online()),
        { uid: 23456, gid: 23456 },
      );
      return provider;
    },
  };
}
