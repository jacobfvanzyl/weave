// One pre-authorized Computer per grant. Persistent Process
// IDs, queue debits, leases and publication receipts outlive every grant.

import { z } from "zod";
import { attachments } from "./attachments.ts";
import { local, scratch, launchHead } from "./scope.ts";
import { permanent } from "./permanent.ts";
import type { Computers } from "./machines.ts";
import { ComputerPool } from "../../compute/engine/pool.ts";
import { Api, ApiError } from "../../compute/engine/sprites/api.ts";
import {
  allowance,
  assignment,
  endpoint,
  lifetime,
  margin,
  matches,
  grantId,
  verifyScope,
  type Assignment,
} from "../../compute/engine/sprites/assigned.ts";
import { SpriteRuntime } from "../../compute/engine/sprites/runtime.ts";
import type { AgentRequest } from "../native/processes.ts";
import type { ProcessAction, ProcessResult } from "../../protocol/thread/v2.ts";
import { processChoices } from "../../compute/engine/resources.ts";
import { linux } from "./linux.ts";
import { database } from "../../compute/cloud.ts";
import { connect } from "./socket.ts";
import { decode } from "./devices.ts";
import { blockedCapture, transfer } from "./transfer.ts";
import { allowCapture, detail, initialize, keepBoth, snapshot, staged, rescueReplica } from "./stopped.ts";
import { checked, type Constraints } from "../../compute/processes/contract.ts";
import type { ComputeGrants, Decision, ExternalAction } from "../../compute/processes/grants/index.ts";
import type { Copies } from "./checkout.ts";
import { replica } from "./replica/transfer.ts";
import { progressOf } from "./replica/progress.ts";
import type { Store } from "./replica/store.ts";
import source from "./replica/replica.py";

export type Scope = { id: string; name: string };
export const personal: Scope = { id: "working", name: "Working Tree" };
const { placement } = linux(personal.id, personal.name, "fly-sprite");
const charge = allowance * 10000;
const grant = assignment.extend({ expires: z.int().positive(), budget: z.int().positive() });
type Grant = z.infer<typeof grant>;
type Envelope = { id: string; retired: number; iv: ArrayBuffer; data: ArrayBuffer };
type Machine = ReturnType<typeof open>;
const access = ({ organization, token }: Assignment) => ({ endpoint, organization, token }) as const;
const api = (slot: Assignment) => new Api(access(slot), placement.profile, connect, undefined, slot.machine);
const deadline = (slot: Grant) => slot.expires - lifetime - margin;
const empty = z.strictObject({});

type StoreFor = (tree: string) => Copies & Store;
function open(
  storage: DurableObjectStorage,
  storeFor: StoreFor,
  slot: Grant,
  retired: boolean,
  scope: Scope,
  grants: ComputeGrants,
  machines?: Computers,
) {
  const tree = scope.id;
  const copies = storeFor(tree);
  const { placement, processes, plan } = linux(tree, scope.name, "fly-sprite");
  const replicaId = tree === personal.id ? slot.machine.id : slot.machine.id + "/" + tree;
  const db = database(storage);
  initialize(db);
  const provider = new SpriteRuntime({
    db,
    plan,
    connect,
    placement,
    access: access(slot),
    maxRuntimeMs: lifetime,
    assigned: slot.machine,
    removed() {
      // Only reached after a scoped 404 and a prior intent to delete.
      db.prepare("UPDATE fly_slots SET removed=1 WHERE id=?").run(slot.machine.id);
    },
    transfer: transfer(db, copies, tree),
    persistent:
      slot.machine.reusable && tree !== local.id
        ? replica(db, copies, replicaId, source, 512, false, (at) =>
            attachments(db).applied("fly-sprite", tree, at),
          )
        : undefined,
    scratch: slot.machine.reusable && tree === local.id ? scratch(db, replicaId) : undefined,
  });
  const pool: ComputerPool = new ComputerPool({
    db,
    externalClock: true,
    budgetMicros: slot.budget,
    computers: [
      {
        provider,
        online: (): boolean => !state.retired,
        // The monthly limit is enforced by Fly and verified before each
        // wake. It is not a local per-command debit or a promise of free use.
        price: slot.machine.reusable
          ? {
              metered: "USD",
              runMicros: 0,
              warmMinuteMicros: 0,
              monthlyLimitMicros: slot.machine.spendCents * 10_000,
            }
          : { metered: "USD", runMicros: charge, warmMinuteMicros: 0 },
      },
    ],
  });
  const valid = (): boolean => !state.retired && Date.now() < deadline(slot);
  const hosts = permanent(db, tree, storeFor, pool, machines);
  const jobs = processes(
    pool,
    slot.machine.reusable ? launchHead(tree, copies) : copies,
    "fly-" + slot.machine.id,
    slot.machine.spendCents * 10_000,
    valid,
    grants,
    hosts.refresh,
    (id) => launchHead(id, storeFor(id)),
  );
  hosts.refresh();
  const state = { slot, db, jobs, pool, provider, retired, valid, hosts };
  return state;
}

// A new installation may have permanent Computers and no Fly assignment.
function unassigned(
  storage: DurableObjectStorage,
  scope: Scope,
  storeFor: StoreFor,
  grants: ComputeGrants,
  machines: Computers,
) {
  const db = database(storage);
  initialize(db);
  const pool = new ComputerPool({ db, externalClock: true, computers: [] });
  const copies = storeFor(scope.id);
  const hosts = permanent(db, scope.id, storeFor, pool, machines);
  const { processes } = linux(scope.id, scope.name, "fly-sprite");
  const jobs = processes(
    pool,
    launchHead(scope.id, copies),
    "",
    0,
    () => false,
    grants,
    hosts.refresh,
    (id) => launchHead(id, storeFor(id)),
  );
  hosts.refresh();
  return { db, pool, jobs, hosts };
}
type Fleet = Machine | ReturnType<typeof unassigned>;
function occupied(current: Fleet) {
  return (
    current.hosts.busy() ||
    !!current.db.prepare("SELECT 1 FROM processes WHERE active=1 LIMIT 1").get() ||
    !!current.db
      .prepare(
        "SELECT 1 FROM compute_queue WHERE state IN ('queued','running','shared','retained','releasing') LIMIT 1",
      )
      .get()
  );
}
// A warm Host may be working in another tree. Only the named Computer
// owns this binding. Keep installation and grant replacement fences global.
function occupiedBy(current: Fleet, computer: string) {
  const queue = current.pool.status(computer);
  return !!(
    queue.running ||
    queue.queued ||
    queue.releasing ||
    queue.retained ||
    current.db
      .prepare("SELECT 1 FROM processes WHERE active=1 AND json_extract(data,'$.info.computer')=? LIMIT 1")
      .get(computer)
  );
}
function busy(current: Machine) {
  return !!current.db.prepare("SELECT 1 AS n FROM leases WHERE active=1 LIMIT 1").get() || occupied(current);
}

function available(current: Machine) {
  return current.valid() && current.pool.spentMicros < current.slot.budget && !busy(current);
}

// This is a queue release, never a synthetic exit. Pin both the command
// and the installed grant. An owner can read back the original decision
// even after a restart, a lost response or a switch to another Project.
async function lostCommand(current: Machine, scope: Scope, data: unknown, release: boolean) {
  const { slot, jobs, pool, provider, db } = current;
  const { id, machine, grant } = z
    .strictObject({
      id: z.string().regex(/^wp-[\w-]{22}$/),
      machine: z.string(),
      grant: z.string(),
    })
    .parse(data);
  if (!slot.machine.reusable || slot.machine.id !== machine || (await grantId(slot.token)) !== grant)
    throw Error("Computer assignment changed");
  const job = jobs.store.read(id);
  if (
    !job.approved ||
    !job.dispatched ||
    job.receipt?.state !== "unknown" ||
    job.info.id !== id ||
    job.info.computer !== "fly-sprite" ||
    job.info.tree !== local.id ||
    job.info.state !== "unknown" ||
    job.info.revision !== 0 ||
    job.info.exitCode !== null ||
    job.info.published !== null
  )
    throw Error("No lost standalone command");
  if (job.coldRelease) {
    if (job.coldRelease.machine !== machine) throw Error("Computer assignment changed");
    return { id, reservation: "released", at: job.coldRelease.at };
  }
  const route = pool.process(job.caller, job.op);
  const queue = pool.status("fly-sprite");
  if (
    scope.id !== local.id ||
    !current.valid() ||
    !route ||
    route.provider !== provider ||
    route.ticket.computer !== "fly-sprite" ||
    route.ticket.state !== "running" ||
    queue.running !== 1 ||
    queue.queued ||
    queue.retained ||
    queue.releasing ||
    staged(db) ||
    blockedCapture(db) ||
    db
      .prepare(
        "SELECT 1 FROM processes WHERE active=1 AND json_extract(data,'$.info.computer')='fly-sprite' LIMIT 1",
      )
      .get()
  )
    throw Error("No exclusive lost reservation");
  if (!release) {
    await provider.recoverScratch(route.key);
    return { id, reservation: "held" };
  }
  await provider.recoverScratch(route.key, (proof) => {
    // Inside the lease transaction. Keep the original queue charge, key,
    // unknown receipt, output and private paths for subsequent inspection.
    const result = db
      .prepare(
        "UPDATE compute_queue SET state='done' WHERE id=? AND source=? AND state='running' AND computer='fly-sprite'",
      )
      .run(route.key, route.ticket.source);
    if (Number(result.changes) !== 1) throw Error("Reservation changed");
    job.coldRelease = { ...proof, machine, at: Date.now() };
    job.info.detail =
      "Outcome unknown. Owner released the reservation after a verified cold stop. Disk preserved. Do not repeat.";
    jobs.store.save(job);
  });
  return { id, reservation: "released", at: job.coldRelease!.at };
}

export class Fly {
  private storage: DurableObjectStorage;
  private grants: ComputeGrants;
  private copies: Copies & Store;
  private storeFor: StoreFor;
  private seal: string;
  readonly scope: Scope;
  private opening?: Promise<Machine | undefined>;
  private machines?: Computers;
  private local?: ReturnType<typeof unassigned>;
  private changing: "assignment" | { computer: string } | false = false;
  private preserving = false;
  private failures = 0;
  private pending = 0;
  released = false;
  constructor(
    storage: DurableObjectStorage,
    storeFor: StoreFor,
    seal: string,
    scope: Scope,
    grants: ComputeGrants,
    machines?: Computers,
  ) {
    this.machines = machines;
    this.grants = grants;
    this.scope = scope;
    this.storage = storage;
    this.storeFor = storeFor;
    this.copies = storeFor(scope.id);
    this.seal = seal;
    storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS fly_slots (seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, retired INTEGER NOT NULL,removed INTEGER NOT NULL DEFAULT 0,iv BLOB,data BLOB)",
    );
  }
  private async key() {
    const seed = decode(this.seal);
    if (seed.byteLength !== 32) throw Error("Missing Computer key");
    const master = await crypto.subtle.importKey("raw", seed, "HKDF", false, ["deriveKey"]);
    const info = new TextEncoder().encode("weave/fly-sprite/assignment/v1");
    return crypto.subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info },
      master,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    );
  }
  private async load() {
    const value = this.storage.sql
      .exec<Envelope>("SELECT id,retired,iv,data FROM fly_slots ORDER BY seq DESC LIMIT 1")
      .toArray()[0];
    if (!value) return;
    const data = await crypto.subtle.decrypt({ name: "AES-GCM", iv: value.iv }, await this.key(), value.data);
    const slot = grant.parse(JSON.parse(new TextDecoder().decode(data)));
    if (slot.machine.id !== value.id) throw Error("Invalid Computer assignment");
    return open(this.storage, this.storeFor, slot, !!value.retired, this.scope, this.grants, this.machines);
  }
  private manager() {
    return (this.opening ??= this.load().catch((error) => {
      this.opening = undefined;
      throw error;
    }));
  }
  private async service(): Promise<Fleet | undefined> {
    const current = await this.manager();
    if (current) return current;
    if (!this.machines?.list().length) return;
    return (this.local ??= unassigned(this.storage, this.scope, this.storeFor, this.grants, this.machines));
  }
  async plannedTree(id: string) {
    return (await this.service())?.jobs.store.read(id, true).info.tree;
  }
  async copyProgress(id: string, phase: "install" | "capture") {
    const current = await this.service();
    if (!current) return;
    const job = current.jobs.store.read(id, true);
    const route = current.pool.process(job.caller, job.op);
    const reservation = route?.provider.reservation(route.key);
    if (!reservation || reservation.state === "released") return;
    return progressOf(current.db, reservation.lease.id, phase);
  }

  // The owning Compute object fences concurrent dispatch and persists the
  // new route only after the original Computer can safely let go.
  async releaseScope(next: Scope) {
    const current = await this.service();
    if (!current) return;
    if (!("slot" in current)) {
      if (this.pending || this.changing || occupied(current) || staged(current.db))
        throw Error("This Computer still owns work.");
      this.released = true;
      await current.jobs.close();
      await current.pool.close();
      await current.hosts.close();
      return;
    }
    if (
      this.pending ||
      this.changing ||
      this.preserving ||
      !current.slot.machine.reusable ||
      occupiedBy(current, "fly-sprite") ||
      current.db.prepare("SELECT 1 FROM leases WHERE active=1 LIMIT 1").get() ||
      staged(current.db) ||
      blockedCapture(current.db) ||
      current.db.prepare("SELECT 1 FROM preparation LIMIT 1").get() ||
      current.provider.cleanupAttempts?.blocked()
    )
      throw Error("This Computer still owns work.");
    this.released = true;
    await current.jobs.close();
    await current.pool.close();
    await current.provider.close();
    await current.hosts.close();
    // Opening a manager verified the whole previous placement and account.
    // Commit this idle handover atomically with fly_scopes. Historical
    // receipts keep the exact tree, Environment and source they approved.
    const { placement } = linux(next.id, next.name, "fly-sprite");
    const binding = JSON.stringify({ placement, organization: current.slot.organization });
    return () => current.db.prepare("UPDATE computer SET binding=? WHERE id=1").run(binding);
  }

  private async arm(ms = 100) {
    const time = Date.now() + ms;
    if (((await this.storage.getAlarm()) ?? Infinity) > time) await this.storage.setAlarm(time);
  }

  private async install(data: unknown) {
    const assignmentData = assignment.parse(data);
    const { machine, organization } = assignmentData;
    const service = await this.service();
    const prior = service && "slot" in service ? service : undefined;
    if (prior?.slot.machine.id === machine.id && prior.slot.token === assignmentData.token) return;
    const renew =
      prior &&
      !prior.retired &&
      prior.slot.machine.reusable &&
      machine.reusable &&
      matches(prior.slot.machine, machine);
    if (
      this.changing ||
      this.pending ||
      (this.local && (occupied(this.local) || staged(this.local.db))) ||
      (prior &&
        ((!prior.retired && !renew) ||
          busy(prior) ||
          staged(prior.db) ||
          prior.slot.organization !== organization))
    )
      throw Error("Existing grant or unresolved work");
    this.changing = "assignment";
    try {
      if (this.scope.id !== local.id) await this.copies.current();
      const expires = await verifyScope(assignmentData);
      if (renew) await api(assignmentData).assignedCold(machine);
      else await api(assignmentData).fresh(machine);
      const slot = {
        ...assignmentData,
        expires,
        budget: (prior?.pool.spentMicros ?? 0) + (machine.reusable ? machine.spendCents * 10_000 : charge),
      };
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const plain = new TextEncoder().encode(JSON.stringify(slot));
      const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await this.key(), plain);
      await this.arm();
      this.storage.transactionSync(() => {
        this.storage.sql.exec("UPDATE fly_slots SET iv=NULL,data=NULL WHERE retired=1 AND data IS NOT NULL");
        if (renew) {
          const result = this.storage.sql.exec(
            "UPDATE fly_slots SET iv=?,data=? WHERE id=? AND retired=0 AND removed=0",
            iv,
            encrypted,
            machine.id,
          );
          if (result.rowsWritten !== 1) throw Error("Unexpected grant change");
          return;
        }
        this.storage.sql.exec(
          "INSERT INTO fly_slots(id,retired,iv,data) VALUES(?,0,?,?)",
          machine.id,
          iv,
          encrypted,
        );
      });
      this.opening = undefined;
      if (this.local) {
        await this.local.jobs.close();
        await this.local.pool.close();
        await this.local.hosts.close();
        this.local = undefined;
      }
      if (prior) {
        await prior.jobs.close();
        await prior.pool.close();
        await prior.provider.close();
        await prior.hosts.close();
      }
      await this.arm();
    } finally {
      this.changing = false;
    }
  }

  private async status() {
    const current = await this.service();
    if (!current || !("slot" in current)) {
      const pending = current && staged(current.db);
      return {
        state: "empty",
        reservedCents: 0,
        invoiceCap: false,
        ...(pending
          ? { pending: { operation: pending.operation, digest: pending.digest, revisionId: pending.base } }
          : {}),
      };
    }
    const { slot, pool } = current;
    this.finishRemoval(current);
    const cleanupTicket = current.provider.cleanupAttempts?.blocked();
    const recovery = staged(current.db);
    const capture = blockedCapture(current.db);
    const retry =
      capture &&
      current.jobs.store
        .active(Date.now())
        .some((id) => current.jobs.store.read(id).info.state === "conflict")
        ? String(capture.ticket)
        : null;
    return {
      state: current.retired
        ? "retired"
        : recovery || retry || cleanupTicket
          ? "pending"
          : busy(current)
            ? "active"
            : available(current)
              ? "ready"
              : "closing",
      name: slot.machine.name,
      id: slot.machine.id,
      organization: slot.organization,
      expires: slot.expires,
      startBy: deadline(slot),
      limitCents: slot.machine.spendCents,
      ...(slot.machine.reusable ? { reusable: true, grantId: await grantId(slot.token) } : {}),
      invoiceCap: false,
      reservedCents: slot.machine.reusable ? 0 : (charge - slot.budget + pool.spentMicros) / 10000,
      ...(retry ? { captureTicket: retry } : {}),
      ...(cleanupTicket ? { cleanupTicket } : {}),
      ...(recovery
        ? {
            pending: {
              operation: String(recovery.operation),
              digest: String(recovery.digest),
              revisionId: String(recovery.base),
            },
          }
        : {}),
    };
  }
  async owner(method: string, data: unknown) {
    if (method === "compute/authorize") await this.install(data);
    else if (method === "compute/check-unknown" || method === "compute/release-unknown") {
      const current = await this.manager();
      if (!current || this.changing || this.pending || this.preserving || current.retired)
        throw Error("Computer unavailable");
      return lostCommand(current, this.scope, data, method === "compute/release-unknown");
    } else if (method === "compute/retry-cleanup") {
      const { ticket } = z.strictObject({ ticket: z.uuid() }).parse(data);
      const current = await this.manager();
      if (
        !current?.provider.cleanupAttempts ||
        this.changing ||
        this.pending ||
        current.retired ||
        current.slot.expires - Date.now() < margin
      )
        throw Error("Computer unavailable");
      await this.admit(async () => current.provider.cleanupAttempts!.retry(ticket));
    } else if (method === "compute/retry-capture") {
      const current = await this.manager();
      if (
        !current ||
        this.changing ||
        this.preserving ||
        current.retired ||
        current.slot.expires - Date.now() < margin
      )
        throw Error("Computer unavailable");
      await this.admit(async () => allowCapture(current.jobs, data));
    } else if (method === "compute/rescue-page") {
      const current = await this.service();
      if (!current) throw Error("No stopped Computer");
      return rescueReplica(current.jobs, this.storeFor, data);
    } else if (method === "compute/rescue") {
      const { digest } = z.strictObject({ digest: z.string().regex(/^[0-9a-f]{64}$/) }).parse(data);
      const current = await this.service();
      if (!current) throw Error("No stopped Computer");
      const pending = staged(current.db);
      if (pending?.token && pending.digest === digest)
        return {
          digest,
          operation: pending.operation,
          revisionId: pending.base,
          revision: pending.position,
          incremental: true,
        };
      const saved = snapshot(current.db, digest);
      return {
        digest,
        data: saved.bytes.toString("base64"),
        operation: saved.operation,
        revisionId: saved.revisionId,
      };
    } else if (method === "compute/keep-both") {
      const current = await this.service();
      if (!current || this.changing || this.preserving) throw Error("Computer unavailable");
      this.preserving = true;
      try {
        return await this.admit(() => keepBoth(current.jobs, this.storeFor, data));
      } finally {
        this.preserving = false;
      }
    } else if (method === "compute/status") empty.parse(data);
    else throw Error("Unsupported request");
    return this.status();
  }

  private async admit<T>(run: () => Promise<T>) {
    this.pending++;
    try {
      await this.arm();
      return await run();
    } finally {
      this.pending--;
      await this.arm();
    }
  }
  async sync(
    computer: string,
    key: string,
    pin: (revision: number) => number,
    expected: number | undefined,
    current: () => boolean,
    checkout = this.scope.id,
  ) {
    const state = await this.service();
    if (!state || this.changing || this.pending || this.preserving || checkout === local.id)
      throw Error("Computer busy");
    const sprite = computer === "fly-sprite";
    const permitted = () =>
      current() &&
      (sprite
        ? "slot" in state && state.valid() && state.slot.machine.reusable === true
        : !!this.machines?.online(computer));
    state.hosts.refresh();
    const provider = sprite && "slot" in state ? state.provider : state.hosts.get(computer, checkout);
    if (
      !permitted() ||
      !provider ||
      ((occupiedBy(state, computer) || (sprite && provider.inventory().busy) || state.hosts.busy(computer)) &&
        !provider.reservation(key)) ||
      staged(state.db)
    )
      throw Error("Computer busy");
    this.changing = { computer };
    try {
      const base = await this.storeFor(checkout).current();
      if (expected != null && expected !== base.revision) throw Error("Working Tree changed");
      const revision = pin(base.revision);
      if (revision !== base.revision) throw Error("Working Tree changed");
      await provider.preload(key, revision, permitted);
      if (!permitted()) throw Error("Unavailable");
      return revision;
    } finally {
      this.changing = false;
    }
  }

  async currentRevision(checkout = this.scope.id) {
    return (await this.storeFor(checkout).current()).revision;
  }

  async inventory() {
    const state = await this.service();
    const computers = (this.machines?.list() ?? [])
      .filter((r) => !r.revoked)
      .map(({ registration: { id, os, arch }, online }) => ({
        id,
        os,
        arch,
        managed: false,
        available: online,
        limitCents: null as number | null,
      }));
    if (state && "slot" in state && state.slot.machine.reusable && !state.retired)
      computers.push({
        id: "fly-sprite",
        os: "linux",
        arch: "amd64",
        managed: true,
        available: state.valid() && !state.provider.lost && !state.provider.cleanupAttempts?.blocked(),
        limitCents: state.slot.machine.spendCents,
      });
    return computers;
  }

  attaching(computer: string) {
    return typeof this.changing === "object" && this.changing.computer === computer;
  }

  // Assignment changes replace the manager. A preload only reserves the
  // idle Computer it targets. Fence admission against the stored plan, not
  // caller input. Reads, replay and controls keep using the original job.
  private checkChange(admitting?: string) {
    if (!this.changing) return;
    if (this.changing === "assignment") throw Error("Computer changing");
    if (!admitting) return;
    const job = this.grants.jobs.read(admitting, true);
    if (!job.approved && this.attaching(job.info.computer)) throw Error("Computer attaching a Working Tree");
  }

  async person(
    raw: ProcessAction,
    constraints?: Constraints,
    checkout = this.scope.id,
  ): Promise<ProcessResult> {
    const action = checked(raw);
    const current = await this.service();
    this.checkChange(action.kind === "start" ? action.id : undefined);
    if (
      action.kind === "resources" &&
      (!current ||
        ("slot" in current && !available(current) && !current.hosts.refresh().some((r) => !r.revoked)))
    )
      return { kind: "resources", choices: await processChoices([]) };
    if (!current) {
      if (action.kind === "list") return { kind: "list", processes: [], before: null };
      throw Error("Computer not authorized");
    }
    if (action.kind === "plan") {
      const prior = current.jobs.store.prior("person", action.key);
      if (prior && prior.info.tree !== checkout) throw Error("Conflicting Project");
    }
    const result =
      action.kind === "start" || action.kind === "stop"
        ? await this.admit(() => current.jobs.person(action, constraints, checkout))
        : await current.jobs.person(action, constraints, checkout);
    const items =
      result.kind === "list" ? result.processes : result.kind === "status" ? [result.process] : [];
    for (const item of items) {
      if (item.published) item.detail = detail(current.db, item.id) || item.detail;
    }
    return result;
  }
  async external(id: string, action: ExternalAction, checkout = this.scope.id) {
    const current = await this.service();
    this.checkChange(action.kind === "start" ? action.id : undefined);
    const grant = this.grants.active(id);
    if (!current || (!grant.personal && grant.tree !== checkout)) throw Error("Computer unavailable");
    const run = () => this.grants.request(current.jobs, id, action, checkout);
    return action.kind === "start" || action.kind === "stop" ? this.admit(run) : run();
  }

  async approve(id: string, action: Decision, checkout = this.scope.id) {
    const current = await this.service();
    this.checkChange(action.id);
    const grant = this.grants.active(id);
    if (!current || (!grant.personal && grant.tree !== checkout)) throw Error("Computer unavailable");
    await this.admit(() => current.jobs.approveClient(id, action.id, action.approval));
  }

  async agent(id: string, request: AgentRequest) {
    if (!id || id === "person") throw Error("Invalid caller");
    const current = await this.service();
    this.checkChange(
      request.kind === "execute" && request.operation.name !== "weave_api"
        ? request.operation.target.process?.id
        : undefined,
    );
    if (!current) throw Error("Computer not authorized");
    if (request.kind === "preview") return current.jobs.agent(id, request);
    return this.admit(() => current.jobs.agent(id, request));
  }

  // Process receipts and cleanup can finish milliseconds apart. Fold
  // them together locally, including on the first read after a restart.
  private finishRemoval(current: Machine) {
    if (current.retired || busy(current) || staged(current.db)) return false;
    if (!current.db.prepare("SELECT id FROM fly_slots WHERE id=? AND removed=1").get(current.slot.machine.id))
      return false;
    this.storage.sql.exec("UPDATE fly_slots SET retired=1 WHERE id=?", current.slot.machine.id);
    current.retired = true;
    return true;
  }

  // Idle disposable grants are also single-use. If no launch claimed one in time,
  // remove only an identified, unused cold Sprite. Never expire a lease,
  // an uncertain launch or retained edits to make room for a new grant.
  private async retire(current: Machine) {
    if (current.retired || busy(current) || staged(current.db) || this.pending || this.changing) return;
    if (current.slot.machine.reusable || this.finishRemoval(current)) return;
    const { machine } = current.slot;
    const service = api(current.slot);
    try {
      await service.fresh(machine);
      if (this.pending || busy(current)) return;
      await service.destroy(machine);
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 404)) throw e;
    }
    this.storage.sql.exec("UPDATE fly_slots SET retired=1 WHERE id=?", machine.id);
    current.retired = true;
  }

  async alarm() {
    const current = await this.service();
    // Preload can span a scheduled tick. An unrelated Computer still needs
    // its deadline, cancellation and publication checks, and the next alarm.
    if (!current || this.changing === "assignment") return;
    const sprite =
      "slot" in current && !current.retired && Date.now() < current.slot.expires ? current : undefined;
    if (!sprite && !this.machines?.list().length) return;
    const { jobs } = current;
    await this.storage.setAlarm(Date.now() + 30000);
    await jobs.tick();
    await current.pool.sweep();
    const active = jobs.store.active(Date.now()).map((id) => jobs.store.read(id).info);
    if (
      !this.pending &&
      sprite?.provider.cleanupAttempts?.blocked() &&
      !active.some((a) => a.computer !== "fly-sprite")
    ) {
      await this.storage.deleteAlarm();
      return;
    }
    if (active.length || this.pending) {
      if (
        !this.pending &&
        (staged(current.db) || blockedCapture(current.db)) &&
        active.every((a) => a.state === "conflict")
      ) {
        await this.storage.deleteAlarm();
        return;
      }
      // A transport outage during publication must not spin the provider,
      // rebill the launch or cause an unbounded stream of R2 operations.
      const publishing = active.some((a) => a.state === "publishing" || a.detail.startsWith("Reconnecting"));
      this.failures = publishing ? Math.min(this.failures + 1, 7) : 0;
      await this.storage.setAlarm(Date.now() + (publishing ? 500 * 2 ** this.failures : 750));
    } else if (!sprite || sprite.slot.machine.reusable) {
      // No polling, idle expiry or destruction for the private Computer.
      if (!occupied(current)) await this.storage.deleteAlarm();
    } else if (available(sprite)) await this.storage.setAlarm(deadline(sprite.slot));
    else {
      await this.retire(sprite);
      if (sprite.retired || busy(sprite)) await this.storage.deleteAlarm();
    }
  }
}
