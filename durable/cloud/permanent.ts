// One permanent, private checkout per Computer and Project. No authority
// over attached user folders, no Sprite dependency and no deletion on release.
import { attachments } from "./attachments.ts";
import { local, scratch } from "./scope.ts";
import { Buffer } from "node:buffer";
import type { ComputerRegistration, RegisteredComputer } from "../../protocol/thread/v2.ts";
import { MachineProvider } from "../../compute/engine/machine.ts";
import type { Database } from "../../compute/engine/database.ts";
import type { ComputerPool } from "../../compute/engine/pool.ts";
import type { Reservation } from "../../compute/engine/receipts.ts";
import { digest } from "../../compute/engine/proposal.ts";
import { resolveEnvironment } from "../../compute/engine/environment.ts";
import { execution, filesOnly } from "../../compute/engine/resources.ts";
import type { ReplicaSession } from "../../compute/engine/sprites/stream.ts";
import type { Computers } from "./machines.ts";
import { replica, type Replica } from "./replica/transfer.ts";
import type { Store } from "./replica/store.ts";
import { initializeTransfers } from "./transfer.ts";

export function installed(tree: string, info: ComputerRegistration) {
  const { id, os, arch, tools, hardware } = info;
  const plan = resolveEnvironment({
    tree,
    environment: { id: os, version: "1", setup: "test -x /bin/bash && test -x /usr/bin/python3" },
  });
  const profile = { id: "personal", trust: "local-account", requires: { os, tools: ["bash", "python3"] } };
  const placement = {
    computer: { id, lifetime: "permanent" as const, capabilities: { os, arch, tools, hardware } },
    tree,
    environment: plan.environment,
    profile,
  };
  return { placement, plan, grant: "registered-" + digest(info) };
}

export function permanentOptions(
  tree: string,
  label: string,
  computers: RegisteredComputer[],
  showStatus = true,
) {
  return computers
    .filter((r) => !r.revoked)
    .map(({ registration: info, online }) => {
      const { placement } = installed(tree, info);
      const name =
        label +
        " · " +
        info.id +
        " (" +
        info.os +
        ", " +
        info.arch +
        (online || !showStatus ? "" : ", offline") +
        ")";
      // There is no automatic default for a permanent OS account.
      return execution(filesOnly("files", tree, name), placement.environment, placement.profile.id, [
        info.id,
      ])[1];
    });
}

// Receipts is a single-installation ledger. Prefix its private table and
// trigger identifiers only. The pool, jobs, and staging tables stay shared.
// These statements are static SQL from Receipts. Data only uses parameters.
function receipts(db: Database, key: string): Database {
  const prefix = "pc_" + digest(key).slice(0, 32) + "_";
  const scope = (q: string) =>
    q.replace(
      /\b(host|preparation|computer|computer_source|forget_installation|leases|output|scrollback)\b/g,
      prefix + "$1",
    );
  return {
    exec: (q) => db.exec(scope(q)),
    prepare: (q) => db.prepare(scope(q)),
    transactionSync: db.transactionSync,
  };
}

class Permanent extends MachineProvider {
  readonly #connect;
  readonly #replica?: Replica;
  constructor(db: Database, tree: string, store: Store, machines: Computers, info: ComputerRegistration) {
    const { placement, plan, grant } = installed(tree, info);
    const key = grant + "/" + tree;
    const copy =
      tree === local.id
        ? undefined
        : replica(db, store, key, "", 512, true, (at) => attachments(db).applied(info.id, tree, at));
    super(
      {
        placement,
        plan,
        db: receipts(db, key),
        replica: !copy
          ? {
              exclusive: false,
              revision: () => 0,
              checkpoint: async () => 0,
            }
          : {
              exclusive: true,
              revision: async (id) => (id === tree ? (await store.current()).revision : -1),
              checkpoint: async (_tree, at, id, final) => {
                if (!final) return at;
                const entry = [...this.store.active.values()].find((e) => e.run?.handle.id === id);
                if (!entry?.run?.exit || entry.run.lost) throw Error("Missing exit proof");
                return copy.capture(entry.lease.id, at, id, this.#session);
              },
            },
      },
      grant,
    );
    this.#replica = copy;
    const folder = copy ? copy.directory.slice("/var/tmp/".length) : "weave-local-" + scratch(db, key);
    this.#connect = () => machines.channel(info.id, folder);
  }
  override inventory() {
    return { ...super.inventory(), terminals: true };
  }
  protected openChannel() {
    return this.#connect();
  }
  readonly #session: ReplicaSession = async (use) => {
    const link = await this.connect();
    const value = await use(async (packet, bytes) => {
      const result = await link.call<{ value: unknown; data: string }>("replica", "", {
        packet,
        ...(bytes ? { data: Buffer.from(bytes).toString("base64") } : {}),
      });
      if (typeof result.data !== "string") throw Error("Malformed Computer transfer");
      return { value: result.value, body: Buffer.from(result.data, "base64") };
    });
    await link.call("closeReplica");
    return value;
  };
  protected override async materialize(entry: Reservation) {
    await this.#replica?.install(
      entry.lease.id,
      entry.request.revision,
      this.#session,
      entry.request.key.startsWith("attach:"),
    );
  }
}

export function permanent(
  db: Database,
  tree: string,
  storeFor: (id: string) => Store,
  pool: ComputerPool,
  machines?: Computers,
) {
  // Keep the checkout and the execution history bound to the original
  // registration. Opening a history route is local-only, even when offline.
  const providers = new Map<string, Map<string, Permanent>>();
  const openers = new Map<string, (tree: string) => Permanent>();
  if (machines) {
    initializeTransfers(db, true);
    db.exec(
      "CREATE TABLE IF NOT EXISTS permanent_checkouts(source TEXT PRIMARY KEY,computer TEXT NOT NULL,tree TEXT NOT NULL)",
    );
  }
  return {
    refresh() {
      if (!machines) return [];
      const list = machines.list();
      for (const { registration: info, revoked } of list) {
        if (providers.has(info.id) || revoked) continue;
        const views = new Map<string, Permanent>();
        const open = (id: string) => {
          const existing = views.get(id);
          if (existing) return existing;
          const view = new Permanent(db, id, storeFor(id), machines, info);
          const source = view.inventory().source;
          db.prepare("INSERT OR IGNORE INTO permanent_checkouts VALUES(?,?,?)").run(source, info.id, id);
          const saved = db.prepare("SELECT * FROM permanent_checkouts WHERE source=?").get(source);
          if (saved?.computer !== info.id || saved.tree !== id) throw Error("Computer checkout mismatch");
          views.set(id, view);
          return view;
        };
        const provider = open(tree);
        pool.add({
          provider,
          checkout: {
            tree: open,
            source(source) {
              const row = db
                .prepare("SELECT tree FROM permanent_checkouts WHERE source=? AND computer=?")
                .get(source, info.id);
              return row ? open(String(row.tree)) : undefined;
            },
          },
          price: { runMicros: 0, warmMinuteMicros: 0 },
          online: () => machines.online(info.id),
        });
        providers.set(info.id, views);
        openers.set(info.id, open);
      }
      return list;
    },
    get: (id: string, checkout = tree) => openers.get(id)?.(checkout),
    busy: (computer?: string) =>
      [...providers].some(
        ([id, views]) =>
          (!computer || id === computer) && [...views.values()].some((p) => p.inventory().busy),
      ),
    close: async () => {
      for (const views of providers.values()) for (const p of views.values()) await p.close();
    },
  };
}
