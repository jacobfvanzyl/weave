// One launch and one private directory through the existing personal link.
// The grant, queue, command history and Fly credential all stay in Compute.
// Transferring a directory never creates a library entry or writes to R2.
import { createHash } from "node:crypto";
import { z } from "zod";
import type { Database } from "../../compute/engine/database.ts";
import { digest } from "../../compute/engine/proposal.ts";
import { command, parseCommand, type CommandPort } from "../../compute/commands.ts";
import { clientPrefix } from "../../compute/processes/index.ts";
import type { ComputeGrants } from "../../compute/processes/grants/index.ts";
import type { Job } from "../../compute/processes/store.ts";
import type { SpriteUsers } from "../../compute/engine/sprites/users.ts";
import type { Api } from "../../compute/engine/sprites/api.ts";
import { lifetime, verifyScope, type Assignment } from "../../compute/engine/sprites/assigned.ts";
import { exchangeDirectory } from "../../compute/engine/sprites/directory.ts";
import type { Bytes } from "../../compute/adapters/channel.ts";
import { mayDirect, type Publisher } from "../mcp/worktree.ts";
import { local } from "./scope.ts";
import { exchangeHost } from "./direct-host.ts";
import type { Computers } from "./machines.ts";
import { machineFolder } from "./permanent.ts";
import { helperTarget } from "./helper.ts";
import { operation, owner, requireDirect as check, streamFiles, forward } from "./direct-files.ts";

export const directPath = "/compute/direct";
const id = z.string().regex(/^wp-[\w-]{22}$/);
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const action = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("inspect") }),
  z.strictObject({ kind: z.literal("inventory") }),
  z.strictObject({
    kind: z.literal("reserve"),
    id: z.string().regex(/^[a-z][a-z0-9-]{0,47}$/),
    uid: z.literal(owner.uid).optional(),
    gid: z.literal(owner.gid).optional(),
    monthlyLimitMicros: z.int().positive().optional(),
    maxRuntimeMs: z.int().positive(),
  }),
  z.strictObject({
    kind: z.literal("start"),
    launch: z.uuid(),
    directory: hash.optional(),
    command: z.string().min(1).max(11000),
  }),
  z.strictObject({ kind: z.literal("lookup"), launch: z.uuid() }),
  z.strictObject({ kind: z.literal("read"), id, cursor: z.int().nonnegative() }),
  z.strictObject({ kind: z.literal("stop"), id }),
  z.strictObject({ kind: z.literal("release") }),
]);
type Action = z.infer<typeof action>;
type Peer = { id: string; identity: string };
type Link = Publisher & { request: string; target: string; peer?: Peer };
const computer = (l: Link) => l.peer?.id ?? "fly-sprite";
type Lease = {
  ticket: string;
  link: Link;
  key: string;
  providerKey: string;
  held: boolean;
  closed?: boolean;
  touched: number;
  pair?: string;
  handed?: string;
  verified?: string;
  verification?: { scope: string; operation: string };
  // An interrupted exchange cannot authorize launch. The protected
  // verifier also holds an OS lock on exactly this pair through exit.
  granted?: boolean;
  streaming?: boolean;
  launch?: string;
  intent?: string;
  returning?: boolean;
};
type Authority = {
  slot?: Assignment;
  api?: Api;
  machines?: Computers;
  db: Database;
  grants: ComputeGrants;
  users?: SpriteUsers;
  key(caller: string, key: string): string;
  available(): boolean;
};

function folder(lease: Lease) {
  return digest([
    "compute-directory/v1",
    lease.link.request,
    lease.link.peer?.identity ?? lease.link.target,
    lease.pair,
  ]);
}
export function target(slot: Assignment) {
  return helperTarget(slot.organization, slot.machine.id, slot.machine.spendCents);
}
export function proof(secret: string) {
  return createHash("sha256")
    .update("compute-relay/v1:" + secret)
    .digest("hex");
}
export function initializeDirect(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS direct_helpers(request TEXT PRIMARY KEY,target TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS direct_links (
      request TEXT PRIMARY KEY, subject TEXT NOT NULL, version INTEGER NOT NULL, target TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS direct_fleets (
      request TEXT PRIMARY KEY, subject TEXT NOT NULL, version INTEGER NOT NULL, target TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS direct_runs (
      ticket TEXT PRIMARY KEY, provider_key TEXT UNIQUE NOT NULL, held INTEGER NOT NULL,
      folder TEXT UNIQUE, record TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS active_direct_runs ON direct_runs (held) WHERE held=1;`);
}
export function held(db: Database): Lease | undefined {
  const r = db.prepare("SELECT record FROM direct_runs WHERE held=1").get();
  return r && JSON.parse(String(r.record));
}
function same(lease: Lease, job: Job) {
  return (
    !!lease.launch &&
    clientPrefix + lease.link.id === job.caller &&
    job.op.key === lease.key &&
    job.info.tree === local.id &&
    job.info.computer === computer(lease.link)
  );
}
export class DirectRuns {
  readonly #port: Authority;
  readonly #target?: string;
  #working = new Set<string>();

  constructor(port: Authority) {
    this.#port = port;
    this.#target = port.slot && target(port.slot);
  }
  #grant(l: Link) {
    const g = this.#port.grants.active(l.id);
    check(g.version === l.version && mayDirect(g));
    return g;
  }
  #fleet(l: Link) {
    const row = this.#port.db.prepare("SELECT * FROM direct_fleets WHERE request=?").get(l.request);
    return row?.subject === l.id && row.version === l.version && row.target === l.target;
  }
  // This permission is opt-in and pinned to the exact existing personal
  // connection. Neither enabling discovery nor relinking upgrades old keys.
  authorizeFleet(data: unknown, write: boolean) {
    const { request, target, enabled } = z
      .strictObject({
        request: hash,
        target: hash,
        enabled: z.boolean().optional(),
      })
      .parse(data);
    const link = this.#link(request);
    check(target === link.target);
    if (write) {
      check(enabled !== undefined);
      if (enabled) {
        this.#grant(link);
        this.#port.db
          .prepare("INSERT OR REPLACE INTO direct_fleets VALUES(?,?,?,?)")
          .run(request, link.id, link.version, target);
      } else {
        this.#port.db.prepare("DELETE FROM direct_fleets WHERE request=?").run(request);
      }
    }
    // Report effective authority. A revoked or replaced grant can leave
    // the original opt-in row behind for auditing.
    let active = this.#fleet(link);
    if (active) {
      try {
        this.#grant(link);
      } catch {
        active = false;
      }
    }
    return { request, target, enabled: active };
  }
  #allowed(l: Link) {
    const g = this.#grant(l);
    if (l.peer) {
      check(this.#fleet(l) && this.#port.machines?.enabled(l.peer.id));
    } else {
      check(this.#port.available() && this.#port.slot?.machine.reusable && l.target === this.#target);
    }
    return g;
  }
  // An MCP caller can bind only an installed helper. It cannot turn an
  // arbitrary bearer of its own choosing into a second long-lived login.
  install(data: unknown, write: boolean) {
    const { request, target } = z.strictObject({ request: hash, target: hash }).parse(data);
    check(target === this.#target && this.#port.available() && this.#port.users);
    const { db } = this.#port;
    if (write) db.prepare("INSERT OR IGNORE INTO direct_helpers VALUES(?,?)").run(request, target);
    const approved = db.prepare("SELECT target FROM direct_helpers WHERE request=?").get(request);
    return { installed: approved?.target === target, request, target };
  }
  link(who: Publisher, request: string, installation: string) {
    const l = { ...who, request: hash.parse(request), target: hash.parse(installation) };
    this.#allowed(l);
    check(this.install({ request: l.request, target: l.target }, false).installed);
    const { db } = this.#port;
    const prior = db.prepare("SELECT subject,version FROM direct_links WHERE request=?").get(request);
    if (prior && (prior.subject !== l.id || prior.version !== l.version)) {
      // A freshly relinked installation can replace a revoked grant only.
      let active = false;
      try {
        active = this.#port.grants.active(String(prior.subject)).version === prior.version;
      } catch {
        /* revoked */
      }
      check(!active);
    }
    db.prepare(
      `INSERT INTO direct_links VALUES(?,?,?,?) ON CONFLICT(request)
      DO UPDATE SET subject=excluded.subject,version=excluded.version,target=excluded.target`,
    ).run(l.request, l.id, l.version, l.target);
    const saved = this.#link(request);
    check(saved.id === l.id && saved.version === l.version && saved.target === l.target);
    return {
      computer: "fly-sprite",
      linked: true,
      request,
      monthlyLimitCents: this.#port.slot!.machine.spendCents,
    };
  }
  #link(request: string): Link {
    const r = this.#port.db.prepare("SELECT * FROM direct_links WHERE request=?").get(request);
    check(r);
    return { id: String(r.subject), version: Number(r.version), request, target: String(r.target) };
  }
  #saved(ticket: string, link: Link) {
    const r = this.#port.db.prepare("SELECT record FROM direct_runs WHERE ticket=?").get(ticket);
    if (!r) return;
    const v: Lease = JSON.parse(String(r.record));
    check(
      v.link.request === link.request &&
        v.link.target === link.target &&
        v.link.version === link.version &&
        v.link.id === link.id &&
        v.link.peer?.id === link.peer?.id &&
        v.link.peer?.identity === link.peer?.identity,
    );
    return v;
  }
  #save(lease: Lease) {
    lease.touched = Date.now();
    this.#port.db
      .prepare(
        `INSERT INTO direct_runs VALUES(?,?,?,?,?)
      ON CONFLICT(ticket) DO UPDATE SET held=excluded.held, folder=excluded.folder,record=excluded.record`,
      )
      .run(
        lease.ticket,
        lease.providerKey,
        Number(lease.held),
        lease.pair && !lease.closed ? folder(lease) : null,
        JSON.stringify(lease),
      );
  }
  #prior(lease: Lease) {
    const job = this.#port.grants.jobs.prior(clientPrefix + lease.link.id, lease.key);
    if (job) check(same(lease, job));
    return job;
  }
  // Called with the provider's private queue key, never an HTTP argument.
  // Once the key has been bound, an expired grant cannot fall back to scratch.
  #binding(key: string, id: string) {
    const row = this.#port.db.prepare("SELECT record FROM direct_runs WHERE provider_key=?").get(key);
    if (!row) return;
    const lease: Lease = JSON.parse(String(row.record));
    this.#allowed(lease.link);
    check(computer(lease.link) === id);
    check(lease.granted && lease.held && !lease.closed && lease.launch && !lease.returning);
    if (!lease.pair) return;
    check(lease.verified && (lease.link.peer || lease.handed === lease.verified));
    return lease;
  }
  directory(key: string) {
    const lease = this.#binding(key, "fly-sprite");
    if (lease) return folder(lease);
  }
  attachment(key: string, id: string) {
    const lease = this.#binding(key, id);
    if (!lease) return;
    check(lease.link.peer && lease.verification && this.#port.machines?.directories(id));
    return { folder: folder(lease), pair: lease.pair, root: lease.verified, ...lease.verification };
  }

  async #exclusive<T>(ticket: string, work: () => Promise<T>) {
    check(!this.#working.has(ticket));
    this.#working.add(ticket);
    try {
      return await work();
    } finally {
      this.#working.delete(ticket);
    }
  }
  async park() {
    const rows = this.#port.db.prepare("SELECT record FROM direct_runs WHERE held=1").all();
    for (const row of rows) {
      const lease: Lease = JSON.parse(String(row.record));
      const { ticket, link } = lease;
      if (this.#working.has(ticket) || Date.now() - lease.touched < 180000) continue;
      await this.#exclusive(ticket, async () => {
        const current = this.#saved(ticket, link);
        if (!current?.held || Date.now() - current.touched < 180000) return;
        const p = this.#prior(current);
        if (p?.approved && !p.receipt) return;
        if (!current.link.peer) await this.#port.users!.leave(ticket);
        current.held = false;
        if (!current.launch) delete current.verified;
        // A pending return keeps exclusive ownership of the pair on disk.
        // Neither timeout nor a missing client is a delivery receipt.
        this.#save(current);
      });
    }
    return held(this.#port.db) ? 30000 : undefined;
  }
  async fetch(
    request: Request,
    port: CommandPort,
    managed: () => { available: boolean } | undefined,
    arm: () => Promise<void>,
  ) {
    const m = /^Bearer ([a-f0-9]{64})$/.exec(request.headers.get("authorization") ?? "");
    check(m);
    const ticket = z.uuid().parse(request.headers.get("X-Compute-Lease"));
    const link = this.#link(proof(m[1]));
    check(request.headers.get("X-Compute-Target") === link.target);
    const grant = this.#grant(link);
    const { machines } = this.#port;
    const registration = request.headers.get("X-Compute-Registration");
    if (registration !== null) {
      check(this.#fleet(link));
      const peer = machines?.active().find((h) => digest(h.registration) === registration);
      check(peer);
      link.peer = { id: peer.registration.id, identity: registration };
    }
    const ready = () => (link.peer ? !!machines?.online(link.peer.id) : !!managed()?.available);
    if (request.method === "GET" && request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      this.#allowed(link);
      check(!link.peer || machines?.directories(link.peer.id));
      const lease = this.#saved(ticket, link);
      check(lease?.granted && !lease.closed && (!lease.launch || lease.returning));
      await arm();
      const current = () => {
        try {
          this.#allowed(link);
          const l = this.#saved(ticket, link);
          return !!l?.granted && !l.closed && (!l.launch || l.returning === true);
        } catch {
          return false;
        }
      };
      return streamFiles(
        current,
        (signal) => (pair, bytes, alive) => this.#exchange(ticket, link, pair, bytes, ready, alive, signal),
      );
    }
    check(
      request.method === "POST" &&
        request.headers.get("Content-Type") === "application/json" &&
        !request.headers.has("Upgrade") &&
        request.body,
    );
    const reader = request.body.getReader();
    const body = new Uint8Array(16384);
    let n = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (n + value.byteLength > body.length) {
        void reader.cancel();
        throw Error("Oversized control request");
      }
      body.set(value, n);
      n += value.byteLength;
    }
    const a = action.parse(
      JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body.subarray(0, n))),
    );
    if (a.kind === "inventory") {
      check(!link.peer);
      this.#grant(link);
      const computers =
        this.#fleet(link) && machines
          ? machines.active().map(({ registration: info, online }) => ({
              id: info.id,
              identity: digest(info),
              os: info.os,
              arch: info.arch,
              tools: info.tools,
              hardware: info.hardware,
              available: online,
              directories: machines.directories(info.id),
              maxRuntimeMs: grant.policy.maxSeconds * 1000,
            }))
          : [];
      // The installed managed target stays pinned to the approved assignment.
      // A replacement must never silently inherit this key.
      const sprite = link.target === this.#target && managed();
      return Response.json(
        { computers, managed: sprite ? { available: sprite.available } : null },
        {
          headers: { "Cache-Control": "no-store" },
        },
      );
    }
    this.#allowed(link);
    if (a.kind === "inspect") {
      return Response.json({ available: ready() }, { headers: { "Cache-Control": "no-store" } });
    }
    const data = await this.#exclusive(ticket, async () => {
      await arm();
      const r = await this.#action(ticket, link, a, port, ready);
      this.#allowed(link);
      return r;
    });
    return Response.json(data, { headers: { "Cache-Control": "no-store" } });
  }

  async *#exchange(
    ticket: string,
    link: Link,
    pair: string,
    body: Bytes,
    ready: () => boolean,
    current: () => boolean,
    signal: AbortSignal,
  ) {
    check(!this.#working.has(ticket) && current());
    this.#working.add(ticket);
    try {
      const lease = this.#saved(ticket, link);
      check(
        lease?.granted &&
          !lease.closed &&
          (!lease.pair || lease.pair === pair) &&
          (!lease.launch || lease.returning),
      );
      check(lease.returning || ready());
      const { slot, api } = this.#port;
      const op = await operation(pair, body, !!lease.returning, !link.peer);
      check(current() && !signal.aborted);
      lease.pair = pair;
      delete lease.verified;
      delete lease.verification;
      if (op.kind !== "verify") delete lease.handed;
      lease.held = lease.streaming = true;
      this.#save(lease);
      let bytes: Bytes;
      if (link.peer) {
        const machines = this.#port.machines!;
        const info = machines.active().find((h) => h.registration.id === link.peer!.id)?.registration;
        check(info && digest(info) === link.peer.identity && machines.directories(info.id));
        const channel = machines.channel(info.id, machineFolder(this.#port.db, info));
        bytes = exchangeHost(channel, folder(lease), op.stream, current, signal);
      } else {
        check(slot && api && this.#port.users);
        await this.#port.users.enter(ticket);
        check(current() && !signal.aborted);
        bytes = exchangeDirectory(
          api.connect(slot.machine, { verifier: folder(lease) }),
          op.stream,
          current,
          signal,
        );
      }
      yield* forward(op, bytes, (kind, root) => {
        if (kind === "handover") lease.handed = root;
        else if (link.peer || lease.handed === root) {
          lease.verified = root;
          if (link.peer) lease.verification = { scope: op.scope, operation: op.operation };
        }
      });
      check(current() && !signal.aborted);
      lease.streaming = false;
      this.#save(lease);
    } finally {
      this.#working.delete(ticket);
    }
  }

  async #action(
    ticket: string,
    link: Link,
    a: Exclude<Action, { kind: "inspect" | "inventory" }>,
    port: CommandPort,
    ready: () => boolean,
  ) {
    const { slot } = this.#port;
    const grant = this.#allowed(link);
    let lease = this.#saved(ticket, link);
    if (a.kind === "reserve") {
      check(a.id === computer(link));
      if (link.peer) {
        check(
          a.uid === undefined &&
            a.gid === undefined &&
            a.monthlyLimitMicros === undefined &&
            a.maxRuntimeMs === grant.policy.maxSeconds * 1000,
        );
      } else {
        check(
          slot &&
            a.uid === owner.uid &&
            a.gid === owner.gid &&
            a.maxRuntimeMs === lifetime &&
            a.monthlyLimitMicros === slot.machine.spendCents * 10000,
        );
      }
      if (lease?.closed) return { reserved: false };
      if (lease?.held && lease.granted) return { reserved: true };
      if (!ready()) return { reserved: false };
      const key = "direct-" + crypto.randomUUID();
      lease ??= {
        ticket,
        link,
        key,
        providerKey: this.#port.key(clientPrefix + link.id, key),
        touched: Date.now(),
        held: true,
      };
      check(!lease.launch);
      lease.held = true;
      this.#save(lease);
      if (!link.peer) await verifyScope(slot!);
      this.#allowed(link);
      lease.granted = true;
      this.#save(lease);
      return { reserved: true };
    }
    if (a.kind === "release" && (!lease || lease.closed)) {
      // Fence a delayed reserve after a lost reply, including before entry.
      if (!lease)
        this.#save({
          ticket,
          link,
          key: "",
          providerKey: "unused-" + ticket,
          held: false,
          closed: true,
          touched: Date.now(),
        });
      return { released: true };
    }
    check(lease && !lease.closed);
    const prior = this.#prior(lease);
    check(lease.granted || a.kind === "release");
    lease.held = true;
    this.#save(lease);
    if (a.kind === "release") {
      check(!lease.launch || (lease.returning && prior?.receipt));
      if (!link.peer) await this.#port.users!.leave(ticket);
      lease.closed = true;
      lease.held = false;
      this.#save(lease);
      return { released: true };
    }
    if (a.kind === "lookup") {
      if (!lease.launch) return null;
      check(lease.launch === a.launch);
      return prior?.approved ? { id: prior.info.id } : null;
    }
    if (a.kind === "start") {
      const intent = digest(a);
      if (lease.launch) {
        check(lease.intent === intent && prior?.approved);
        return { id: prior.info.id };
      }
      check(
        !prior &&
          !lease.streaming &&
          ready() &&
          lease.pair === a.directory &&
          (!lease.pair ||
            (lease.verified && (link.peer ? lease.verification : lease.handed === lease.verified))),
      );
      const request = parseCommand({
        kind: "exec",
        key: lease.key,
        computer: computer(link),
        command: a.command,
        pty: false,
        waitMs: 0,
      });
      check(request.kind === "exec");
      this.#allowed(link);
      lease.launch = a.launch;
      lease.intent = intent;
      this.#save(lease);
      const r = await command(port, request, grant, local.id);
      check(r.kind === "execution" && r.info.computer === computer(link) && r.info.tree === null);
      return { id: r.info.id };
    }
    check(prior?.approved && prior.info.id === a.id);
    if (a.kind === "stop") {
      const r = await command(port, { ...a, key: "stop-" + ticket }, grant, local.id);
      check(r.kind === "execution");
      return { id: a.id };
    }
    const r = await command(port, { kind: "output", id: a.id, cursor: a.cursor }, grant, local.id);
    check(
      r.kind === "execution" &&
        r.info.id === a.id &&
        r.info.tree === null &&
        !r.info.pty &&
        r.info.computer === computer(link),
    );
    const result = { id: a.id, output: r.output, gap: r.gap, next: r.next };
    // Drain the last log page before the controller advances to capture.
    if (!r.output.length) {
      if (r.info.state === "unknown") return { ...result, lost: true };
      if (["succeeded", "failed", "cancelled"].includes(r.info.state) && this.#prior(lease)?.receipt) {
        if (r.info.exitCode == null && r.info.state !== "cancelled") return { ...result, lost: true };
        // Publication follows the per-command writer barrier. Unrelated
        // commands may legitimately still hold the physical machine.
        lease.returning = true;
        this.#save(lease);
        return {
          ...result,
          exit:
            r.info.state === "cancelled" ? { kind: "cancelled" } : { kind: "exited", code: r.info.exitCode },
        };
      }
    }
    return result;
  }
}
