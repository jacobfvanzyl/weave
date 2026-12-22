// One machine, one queue and one spending authority. The installed machine
// outlives each checkout. The original unprefixed ledger remains addressable
// so pre-upgrade launches keep their source nonce and receipts.
import type { Database } from "../../compute/engine/database.ts";
import type { ComputerPool } from "../../compute/engine/pool.ts";
import { allowance, endpoint, lifetime, type Assignment } from "../../compute/engine/sprites/assigned.ts";
import type { SpriteUsers } from "../../compute/engine/sprites/users.ts";
import { SpriteRuntime } from "../../compute/engine/sprites/runtime.ts";
import type { Copies } from "./checkout.ts";
import { receipts } from "./ledger.ts";
import { attachments } from "./attachments.ts";
import { local, scratch, personal, type Scope } from "./scope.ts";
import { linux } from "./linux.ts";
import { connect } from "./socket.ts";
import { transfer } from "./transfer.ts";
import { replica } from "./replica/transfer.ts";
import type { Store } from "./replica/store.ts";
import source from "./replica/replica.py";

export function registerSprite(
  db: Database,
  pool: ComputerPool,
  slot: Assignment,
  initial: Scope,
  storeFor: (tree: string) => Copies & Store,
  online: () => boolean,
  users?: SpriteUsers,
  relayDirectory?: (key: string) => string | undefined,
) {
  const name = "fly-sprite";
  const { machine, organization, token } = slot;
  const views = new Map<string, SpriteRuntime>();
  db.exec(`CREATE TABLE IF NOT EXISTS sprite_checkouts(
    source TEXT PRIMARY KEY, tree TEXT UNIQUE NOT NULL, busy INTEGER NOT NULL DEFAULT 0)`);
  function open(tree: string) {
    const cached = views.get(tree);
    if (cached) return cached;
    if (tree !== initial.id && !machine.reusable) throw Error("Not a reusable Computer");
    const copies = storeFor(tree);
    const { placement, plan } = linux(tree, tree, name);
    const replicaId = tree === personal.id ? machine.id : machine.id + "/" + tree;
    const ledger = tree === initial.id ? db : receipts(db, name + "/" + tree);
    const view = new SpriteRuntime({
      db: ledger,
      plan,
      connect,
      placement,
      access: { endpoint, organization, token },
      maxRuntimeMs: lifetime,
      assigned: machine,
      removed() {
        db.prepare("UPDATE fly_slots SET removed=1 WHERE id=?").run(machine.id);
      },
      transfer: transfer(db, copies, tree),
      persistent:
        machine.reusable && tree !== local.id
          ? replica(db, copies, replicaId, source, 512, false, (at) =>
              attachments(db).applied(name, tree, at),
            )
          : undefined,
      scratch: machine.reusable && tree === local.id ? scratch(db, replicaId) : undefined,
      users,
      relayDirectory: machine.reusable && tree === local.id ? relayDirectory : undefined,
    });
    const nonce = view.inventory().source;
    ledger
      .prepare(
        `INSERT OR IGNORE INTO sprite_checkouts(source,tree,busy)
      VALUES(?,?,EXISTS(SELECT 1 FROM leases WHERE active=1))`,
      )
      .run(nonce, tree);
    const saved = db.prepare("SELECT tree FROM sprite_checkouts WHERE source=?").get(nonce);
    if (saved?.tree !== tree) throw Error("Unexpected Computer checkout identity");
    // Reopen active ledgers on eviction without opening every historical
    // directory. These triggers run atomically with the private receipt.
    ledger.exec(`CREATE TRIGGER IF NOT EXISTS active_checkout AFTER INSERT ON leases
      BEGIN UPDATE sprite_checkouts SET busy=EXISTS(SELECT 1 FROM leases WHERE active=1)
      WHERE source=(SELECT nonce FROM computer_source WHERE id=1); END;
      CREATE TRIGGER IF NOT EXISTS inactive_checkout AFTER UPDATE OF active ON leases
      BEGIN UPDATE sprite_checkouts SET busy=EXISTS(SELECT 1 FROM leases WHERE active=1)
      WHERE source=(SELECT nonce FROM computer_source WHERE id=1); END;`);
    views.set(tree, view);
    return view;
  }
  const checkout = {
    tree: open,
    source(source: string) {
      const row = db.prepare("SELECT tree FROM sprite_checkouts WHERE source=?").get(source);
      return row ? open(String(row.tree)) : undefined;
    },
  };
  const provider = open(initial.id);
  for (const { tree } of db.prepare("SELECT tree FROM sprite_checkouts WHERE busy=1").all())
    open(String(tree));
  pool.add({
    provider,
    online,
    checkout: machine.reusable ? checkout : undefined,
    // Machine-only launches have no writable checkout. Direct replicas
    // additionally hold the unique pair in the trusted transfer ledger.
    lane: users ? (key, tree) => (tree === local.id ? "task:" + key : "tree:" + tree) : undefined,
    // The grant applies to the machine, including commands without files.
    price: machine.reusable
      ? { metered: "USD", runMicros: 0, warmMinuteMicros: 0, monthlyLimitMicros: machine.spendCents * 10_000 }
      : { metered: "USD", runMicros: allowance * 10000, warmMinuteMicros: 0 },
  });
  return {
    get: open,
    busy: () => !!users?.busy() || !!db.prepare("SELECT 1 FROM sprite_checkouts WHERE busy=1 LIMIT 1").get(),
    lost: () => [...views.values()].some((v) => v.lost),
    cleanup: () => [...views.values()].map((v) => v.cleanupAttempts).find((c) => c?.blocked()),
    async close() {
      for (const view of views.values()) await view.close();
    },
  };
}
