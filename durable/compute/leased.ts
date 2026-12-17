import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { EnvironmentUnavailable, SpawnRefused } from "../../protocol/compute/index.ts";
import type { ComputeProvider, Execution, Lease, ProcessHandle, Size } from "../../protocol/compute/index.ts";
import { validate } from "./placement.ts";
import type { Placement } from "./placement.ts";
import { Receipts, type Reservation, type ReservationProof } from "./receipts.ts";
import { bindEnvironment, type Definition, type EnvironmentPlan } from "./environment.ts";
import { bootstrap, type Bootstrap } from "./bootstrap.ts";

// Native attachments require a machine that can verify the reserved
// directory and wait for writers to stop. Other providers use fixtures.
export interface WriterReplica {
  binding: string;
  revision(tree: string): Promise<number>;
  ready(approved: number): Promise<void>;
  reserve(approved: number): Promise<ReservationProof>;
  refused(proof: ReservationProof): Promise<void>;
  published(position: number): Promise<void>;
  checkpointWriter(proof: ReservationProof, final: boolean, save: () => void): Promise<number>;
}

export type Replica =
  | WriterReplica
  | {
      revision(tree: string): number;
      checkpoint(tree: string, base: number, process: string, final: boolean): number;
    };

export interface ComputerOptions {
  placement: Placement;
  plan: EnvironmentPlan;
  db: DatabaseSync;
  replica: Replica;
}

type Permission = Readonly<{
  reference: string;
  caller: string;
  tree: string;
  computer: string;
  description: string;
  active(): boolean;
}>;

// Shared durability and publication rules for single-owner Node providers.
// Machine transports only control readiness, execution and cleanup.
export abstract class LeasedProvider implements ComputeProvider {
  readonly permission?: Permission;
  protected readonly store: Receipts;
  protected readonly placement: Placement;
  protected closed = false;
  protected readonly replica: Replica;
  readonly #definition: Definition;
  readonly #exclusive: string[];
  #tail = Promise.resolve();

  constructor(options: ComputerOptions, binding: string, permission?: Permission) {
    if (
      (options.placement.access !== undefined && options.placement.access !== permission?.reference) ||
      (permission &&
        (permission.computer !== options.placement.computer.id || permission.tree !== options.placement.tree))
    )
      throw Error("Incompatible access scope");
    this.permission = permission;
    this.placement = structuredClone({
      ...options.placement,
      ...(permission ? { access: permission.reference } : {}),
    });
    this.#definition = bindEnvironment(this.placement, options.plan);
    this.replica = options.replica;
    const key = "binding" in this.replica ? JSON.stringify([binding, this.replica.binding]) : binding;
    // A shared managed backend may allocate many isolated machines. A
    // permanent connector and a writable native attachment each have one owner.
    const resources = [];
    if (this.placement.computer.lifetime === "permanent") resources.push(["connector", binding]);
    if ("binding" in this.replica) resources.push(["replica", this.replica.binding]);
    this.#exclusive = resources.map((resource) =>
      createHash("sha256").update(JSON.stringify(resource)).digest("hex"),
    );
    this.store = new Receipts(options.db, this.placement, key);
  }

  abstract inspect(id: string): ReturnType<ComputeProvider["inspect"]>;
  abstract write(handle: ProcessHandle, bytes: Uint8Array): Promise<void>;
  abstract resize(handle: ProcessHandle, size: Size): Promise<void>;
  abstract cancel(handle: ProcessHandle): Promise<void>;
  protected abstract provision(): Promise<void>;
  protected abstract prepareEnvironment(step: Bootstrap): Promise<void>;
  protected abstract ready(): Promise<void>;
  protected abstract dispatch(entry: Reservation, current?: () => boolean): Promise<void>;
  protected abstract cleanup(): Promise<void>;
  protected async refresh(_entry: Reservation) {}
  protected async published(_entry: Reservation) {}
  protected forget(_entry: Reservation) {}
  protected abstract disconnect(): void | Promise<void>;
  protected runtime = 0;

  // The logical placement is known before acquiring or contacting a machine.
  binding() {
    const { tree, computer, environment, profile, access } = this.placement;
    return structuredClone({
      tree,
      placement: { computer: computer.id, environment, profile, ...(access ? { access } : {}) },
    });
  }

  // Only local evidence. Selecting a Computer must never connect to one.
  inventory() {
    const permanent = this.placement.computer.lifetime === "permanent";
    const host = permanent ? this.store.host() : undefined;
    return {
      placement: structuredClone(this.placement),
      source: this.store.source,
      exclusive: [...this.#exclusive],
      host: typeof host === "string" ? createHash("sha256").update(host).digest("hex") : undefined,
      resident: permanent || !!this.store.machine?.id,
      unavailable: this.closed || !!this.store.machine?.deleting,
      busy: [...this.store.active.values()].some((r) => r.state !== "detached"),
    };
  }

  reservation(key: string) {
    const entry = this.store.find("request_key", key);
    if (entry) return { lease: { ...entry.lease }, state: entry.state, started: !!entry.run };
  }

  async revision() {
    return this.replica.revision(this.placement.tree);
  }

  // Loss of access stops new work. It cannot prevent observing a launch
  // receipt, publishing local edits or cleaning up after an existing run.
  protected authorize(current?: () => boolean) {
    if ((current && !current()) || (this.permission && !this.permission.active()))
      throw new SpawnRefused("Original grant unavailable");
  }

  protected get environmentDirectory() {
    return this.store.preparation(false).directory;
  }

  async #prepareEnvironment(allowCreate: boolean) {
    try {
      const intent = this.store.preparation(allowCreate);
      await this.prepareEnvironment(bootstrap(this.#definition, intent));
    } catch {
      throw new EnvironmentUnavailable();
    }
  }

  // Serialize lifecycle changes across network awaits. Output and exit
  // notifications continue independently while another lease prepares.
  protected serial<T>(fn: () => Promise<T>) {
    const result = this.#tail.then(() => {
      if (this.closed) throw Error("Provider closed");
      return fn();
    });
    this.#tail = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  async close() {
    this.closed = true;
    await this.disconnect();
    await this.#tail;
  }

  acquire(execution: Execution) {
    const request = structuredClone(execution);
    return this.serial(async () => {
      validate(request, this.placement);
      this.authorize();
      const prior = this.store.find("request_key", request.key);
      if (prior) {
        if (!isDeepStrictEqual(prior.request, request)) throw Error("Request key conflict");
        if (prior.state === "released") throw Error("Lease released");
        return { ...prior.lease };
      }
      if (this.store.machine?.deleting) throw Error("Cleanup pending");
      const lease = { computer: request.computer, id: crypto.randomUUID() };
      this.store.save({ lease, request, state: "acquired" });
      return { ...lease };
    });
  }

  #lease(lease: Lease) {
    const r = this.store.find("id", lease.id);
    if (!r || r.lease.computer !== lease.computer) throw Error("Invalid lease");
    return r;
  }

  prepare(lease: Lease, current?: () => boolean) {
    return this.serial(async () => {
      const r = this.#lease(lease);
      if (r.state === "attached") return;
      if (r.state !== "acquired" && r.state !== "prepared") throw Error("Cannot prepare lease");
      this.authorize(current);
      await this.provision();
      this.authorize(current);
      await this.#prepareEnvironment(r.state === "acquired");
      r.state = "prepared";
      this.store.save(r);
    });
  }

  async #check(r: Reservation) {
    if ((await this.replica.revision(r.request.tree)) !== r.request.revision)
      throw new SpawnRefused("Revision unavailable");
  }

  attach(lease: Lease) {
    return this.serial(async () => {
      const r = this.#lease(lease);
      if (r.state === "attached") return;
      if (r.state !== "prepared") throw Error("Computer not prepared");
      this.authorize();
      await this.#check(r);
      if ("reserve" in this.replica) {
        if ([...this.store.active.values()].some((other) => other.state === "attached"))
          throw new SpawnRefused("Replica busy");
        await this.replica.ready(r.request.revision);
      }
      r.state = "attached";
      this.store.save(r);
    });
  }

  spawn(lease: Lease, current?: () => boolean) {
    return this.serial(async () => {
      const r = this.#lease(lease);
      if (r.state !== "attached") throw Error("No attachment");
      if (r.run) {
        if (!r.run.session || r.run.lost) throw Error("Unconfirmed process");
        return structuredClone(r.run.handle);
      }
      if ([...this.store.active.values()].some((other) => other.run?.published === null))
        throw new SpawnRefused("Replica busy");
      this.authorize(current);
      try {
        await this.ready();
        // A restart or disk change can occur even after a lease attached.
        await this.#prepareEnvironment(false);
        await this.#check(r);
      } catch (error) {
        if (error instanceof EnvironmentUnavailable) throw error;
        throw new SpawnRefused("Computer or revision unavailable");
      }
      if (this.closed) throw new SpawnRefused("Provider closed");
      this.authorize(current);
      const handle = { id: crypto.randomUUID(), lease: r.lease };
      r.run = {
        handle,
        exit: null,
        published: null,
        base: r.request.revision,
        deadline: Date.now() + this.runtime,
      };
      // Write intent before sending argv. With no session ID after a crash,
      // there is no safe recovery path that involves sending argv again.
      this.store.save(r);
      await this.dispatch(r, current);
      return structuredClone(handle);
    });
  }

  reconcile(key: string) {
    return this.serial(async () => {
      const r = this.store.find("request_key", key);
      if (!r?.run || r.run.lost) return null;
      if (!r.run.exit) await this.refresh(r);
      if (!r.run.session || r.run.lost) return null;
      const { handle, exit, published } = r.run;
      return structuredClone({
        handle,
        exit,
        published,
        ...(r.run.unconfirmed ? { unconfirmed: true as const } : {}),
      });
    });
  }

  protected process(handle: ProcessHandle) {
    const r = this.#lease(handle.lease);
    if (!r.run || r.run.handle.id !== handle.id) throw Error("Unknown process");
    return r.run;
  }

  observe(handle: ProcessHandle, cursor: number) {
    return this.serial(async () => {
      const run = this.process(handle);
      if (!run.exit) await this.refresh(this.#lease(handle.lease));
      if (run.lost) throw Error("Process unavailable");
      const page = this.store.read(handle.id, cursor);
      if (run.gap && !page.output.length) throw Error("Output gap");
      return { ...page, exit: structuredClone(run.exit) };
    });
  }

  checkpoint(handle: ProcessHandle) {
    return this.serial(async () => {
      const run = this.process(handle);
      if (run.published !== null) return run.published;
      const r = this.#lease(handle.lease);
      if (!run.exit) await this.refresh(r);
      if (!run.session || run.lost) throw Error("Process unavailable");
      if ("checkpointWriter" in this.replica) {
        if (!run.reservation) throw Error("Missing reservation");
        run.base = await this.replica.checkpointWriter(run.reservation, !!run.exit, () => this.store.save(r));
      } else {
        run.base = this.replica.checkpoint(r.request.tree, run.base, handle.id, !!run.exit);
      }
      if (run.exit) run.published = run.base;
      this.store.save(r);
      return run.base;
    });
  }

  detach(lease: Lease) {
    return this.serial(async () => {
      const r = this.#lease(lease);
      if (r.state === "released" || r.state === "detached") return;
      if (r.run?.published === null) throw Error("Live or unpublished process");
      if (r.run) await this.published(r);
      r.state = "detached";
      this.store.save(r);
    });
  }

  release(lease: Lease) {
    return this.serial(async () => {
      const r = this.#lease(lease);
      if (r.state === "released") return;
      if (r.state === "attached") throw Error("Detach before release");
      if (this.store.active.size === 1) await this.cleanup();
      r.state = "released";
      this.store.save(r);
      this.forget(r);
    });
  }
}
