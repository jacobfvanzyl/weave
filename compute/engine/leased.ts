import { createHash } from "node:crypto";
import type { Database } from "./database.ts";
import { isDeepStrictEqual } from "node:util";
import { EnvironmentUnavailable, SpawnRefused } from "../contract/index.ts";
import type { ComputeProvider, Execution, Lease, ProcessHandle, Size } from "../contract/index.ts";
import { validate } from "./placement.ts";
import type { Placement } from "./placement.ts";
import { Receipts, TransferPending, type Reservation, type ReservationProof } from "./receipts.ts";
import { bindEnvironment, type Definition, type EnvironmentPlan } from "./environment.ts";
import { bootstrap, type Bootstrap } from "./bootstrap.ts";

// Native attachments require a machine that can verify the reserved
// directory and wait for writers to stop. Other providers use fixtures.
export interface WriterReplica {
  readonly live?: true;
  binding: string;
  revision(tree: string): Promise<number>;
  ready(approved: number): Promise<void>;
  reserve(approved: number, shared?: boolean): Promise<ReservationProof>;
  verify?(proof: ReservationProof, approved: number): Promise<void>;
  refused(proof: ReservationProof): Promise<void>;
  published(position: number): Promise<void>;
  checkpointWriter(
    proof: ReservationProof,
    final: boolean,
    save: () => void,
    last?: boolean,
  ): Promise<number>;
}

export type Replica =
  | WriterReplica
  | {
      readonly exclusive?: boolean;
      revision(tree: string): number | Promise<number>;
      checkpoint(tree: string, base: number, process: string, final: boolean): number | Promise<number>;
    };

export interface ComputerOptions {
  placement: Placement;
  plan: EnvironmentPlan;
  db: Database;
  replica: Replica;
  onCapture?(key: string): Promise<void>;
  // Only for a durable reservation with proof no process was dispatched.
  onUnstarted?(key: string): Promise<void>;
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
  readonly #onUnstarted?: ComputerOptions["onUnstarted"];
  readonly #onCapture?: ComputerOptions["onCapture"];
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
    this.#onCapture = options.onCapture;
    this.#onUnstarted = options.onUnstarted;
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
  protected abstract provision(entry: Reservation): Promise<void>;
  protected independent = false;
  protected async releaseLease(_entry: Reservation): Promise<void> {}
  protected abstract prepareEnvironment(step: Bootstrap, recheck: () => Bootstrap): Promise<void>;
  protected async materialize(_entry: Reservation): Promise<void> {}
  protected abstract ready(): Promise<void>;
  protected abstract dispatch(entry: Reservation, current?: () => boolean): Promise<void>;
  protected abstract cleanup(): Promise<void>;
  protected async refresh(_entry: Reservation) {}
  protected async published(_entry: Reservation) {}
  protected forget(_entry: Reservation) {}
  protected abstract disconnect(): void | Promise<void>;
  protected runtime = 0;
  #nextSync = 0;
  protected async renew(_entry: Reservation, _until: number) {}

  extend(handle: ProcessHandle, until: number) {
    return this.serial(async () => {
      const r = this.#lease(handle.lease);
      const run = this.process(handle);
      if (
        !run.session ||
        run.lost ||
        run.exit ||
        !run.startedAt ||
        !r.request.limitMs ||
        !Number.isSafeInteger(until) ||
        until < run.deadline ||
        run.deadline <= Date.now() ||
        (this.runtime && until > run.startedAt + this.runtime)
      )
        throw Error("Process extension unavailable");
      if (until === run.deadline) return;
      await this.renew(r, until);
      run.deadline = until;
      this.store.save(r);
    });
  }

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
    const sharing = this.shareable();
    return {
      // Retained machine state can be visible even with an exclusive writer.
      sharedMachine: permanent,
      independent: this.independent,
      sharing,
      runtime: this.runtime,
      terminals: sharing,
      shareable:
        sharing && [...this.store.active.values()].every((r) => r.state === "detached" || this.#live(r)),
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
    if (entry) {
      const run = entry.run;
      return {
        lease: { ...entry.lease },
        state: entry.state,
        started: !!run,
        confirmed: !!(run?.session && !run.unconfirmed && !run.lost && !run.exit),
        startedAt: run?.startedAt,
        deadline: run?.deadline,
        handle: run && structuredClone(run.handle),
        exit: structuredClone(run?.exit),
        lost: run?.lost,
      };
    }
  }

  #live(entry: Reservation) {
    return !!(
      entry.request.shared &&
      entry.run?.session &&
      !entry.run.unconfirmed &&
      !entry.run.lost &&
      !entry.run.exit
    );
  }

  private shareable() {
    return (
      !this.permission && ("reserve" in this.replica ? this.replica.live === true : !this.replica.exclusive)
    );
  }

  #compatible(entry: Reservation, other: Reservation) {
    return this.independent || (entry.request.shared && this.#live(other) && this.shareable());
  }

  protected sibling(entry: Reservation) {
    return [...this.store.active.values()].find(
      (other) => other !== entry && other.run?.published === null && this.#compatible(entry, other),
    )?.run?.reservation;
  }

  // One live sync loop per installation, independent of viewers. Throttle
  // scans even when several Processes share this reservation.
  async synchronize(key: string) {
    const entry = this.store.find("request_key", key);
    if (!entry?.run?.reservation?.live || !this.#live(entry) || this.#nextSync > Date.now()) return;
    this.#nextSync = Date.now() + 1000;
    return this.checkpoint(entry.run.handle);
  }

  // Read only committed output. Monitoring and publication are independent
  // of clients, so even a lost machine can show its last known bytes.
  logs(handle: ProcessHandle, cursor: number) {
    const run = this.process(handle);
    const page = this.store.tail(handle.id, cursor);
    return { ...page, gap: page.gap || (!cursor && !!run.gap) };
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

  async #prepareEnvironment(allowCreate: boolean, current?: () => boolean) {
    try {
      const intent = this.store.preparation(allowCreate);
      await this.prepareEnvironment(bootstrap(this.#definition, intent), () => {
        this.authorize(current);
        const existing = this.store.preparation(false);
        if (existing.directory !== intent.directory) throw new EnvironmentUnavailable();
        return bootstrap(this.#definition, existing);
      });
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

  // A synchronization lease uses the same setup, revision verification
  // and parking path as a launch. It can never pass the spawn boundary.
  async preload(key: string, revision: number, current: () => boolean) {
    if (!key.startsWith("attach:") || !current()) throw Error("Invalid attachment");
    const { computer, tree, environment, profile } = this.placement;
    const previous = this.store.find("request_key", key);
    if (previous?.state === "detached") await this.release(previous.lease);
    if (previous?.state === "released" || previous?.state === "detached") {
      if (revision !== previous.request.revision) throw Error("Changed checkout");
      if (previous.synchronized) return;
      // A restart can lose the caller's acknowledgement of a verified
      // checkpoint. Never repeat the page or treat it as a complete copy.
      if (previous.missing != null) throw new TransferPending(previous.missing);
      throw Error("Unconfirmed checkout");
    }
    if (this.store.active.size && !previous) throw Error("Computer busy");
    const lease = await this.acquire({
      key,
      computer: computer.id,
      tree,
      environment,
      profile,
      directory: "",
      revision,
      program: { mode: "command", command: ":" },
    });
    try {
      await this.prepare(lease, current);
      this.authorize(current);
      await this.attach(lease);
      this.authorize(current);
    } finally {
      await this.detach(lease);
      await this.release(lease);
    }
  }

  acquire(execution: Execution) {
    const request = structuredClone(execution);
    return this.serial(async () => {
      validate(request, this.placement);
      if (this.runtime && (request.limitMs ?? 0) > this.runtime)
        throw new SpawnRefused("Provider runtime exceeded");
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
      if (r.state === "installing" && !r.run) {
        // Consume the checkpoint before doing more work. An interruption
        // from here to the next checkpoint has ordinary fail-closed semantics.
        this.authorize(current);
        r.state = "prepared";
        this.store.save(r);
        await this.#check(r);
        this.authorize(current);
        await this.ready();
        return;
      }
      if (r.state !== "acquired" && r.state !== "prepared") throw Error("Cannot prepare lease");
      this.authorize(current);
      await this.provision(r);
      this.authorize(current);
      await this.#prepareEnvironment(r.state === "acquired", current);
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
        if (
          [...this.store.active.values()].some(
            (other) => other.state === "attached" && !this.#compatible(r, other),
          )
        )
          throw new SpawnRefused("Replica busy");
        const sibling = this.sibling(r);
        if (sibling) {
          if (!this.replica.verify) throw new SpawnRefused("Live verification unavailable");
          await this.replica.verify(sibling, r.request.revision);
        } else await this.replica.ready(r.request.revision);
      }
      try {
        await this.materialize(r);
      } catch (error) {
        if (error instanceof TransferPending) {
          const left = error.remaining;
          if (r.run || !Number.isSafeInteger(left) || left < 0 || left >= (r.missing ?? Infinity))
            throw Error("No verified checkout progress");
          r.missing = left;
          r.state = "installing";
          this.store.save(r);
        }
        throw error;
      }
      delete r.missing;
      if (r.request.key.startsWith("attach:")) r.synchronized = true;
      r.state = "attached";
      this.store.save(r);
    });
  }

  spawn(lease: Lease, current?: () => boolean) {
    return this.serial(async () => {
      const r = this.#lease(lease);
      if (r.request.key.startsWith("attach:")) throw new SpawnRefused("Attachment only");
      if (r.state !== "attached") throw Error("No attachment");
      if (r.run) {
        if (!r.run.session || r.run.lost) throw Error("Unconfirmed process");
        return structuredClone(r.run.handle);
      }
      if (
        [...this.store.active.values()].some(
          (other) => other.run?.published === null && !this.#compatible(r, other),
        )
      )
        throw new SpawnRefused("Replica busy");
      this.authorize(current);
      try {
        await this.ready();
        // A restart or disk change can occur even after a lease attached.
        await this.#prepareEnvironment(false, current);
        await this.#check(r);
      } catch (error) {
        if (error instanceof EnvironmentUnavailable) throw error;
        throw new SpawnRefused("Computer or revision unavailable");
      }
      if (this.closed) throw new SpawnRefused("Provider closed");
      this.authorize(current);
      const handle = { id: crypto.randomUUID(), lease: r.lease };
      const startedAt = Date.now();
      r.run = {
        handle,
        exit: null,
        published: null,
        base: r.request.revision,
        startedAt,
        deadline: startedAt + (r.request.limitMs ?? this.runtime),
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
      // A known exit remains authoritative even if the provider expired all logs.
      if (run.gap && !page.output.length && !run.exit) throw Error("Output gap");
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
      if (run.exit) await this.#onCapture?.(r.request.key);
      if ("checkpointWriter" in this.replica) {
        if (!run.reservation) throw Error("Missing reservation");
        const last =
          !!run.exit &&
          ![...this.store.active.values()].some((other) => other !== r && other.run?.published === null);
        run.base = await this.replica.checkpointWriter(
          run.reservation,
          !!run.exit,
          () => this.store.save(r),
          last,
        );
      } else {
        run.base = await this.replica.checkpoint(r.request.tree, run.base, handle.id, !!run.exit);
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
      else await this.#onUnstarted?.(r.request.key);
      r.state = "detached";
      this.store.save(r);
    });
  }

  release(lease: Lease) {
    return this.serial(async () => {
      const r = this.#lease(lease);
      if (r.state === "released") return;
      if (r.state === "attached") throw Error("Detach before release");
      await this.releaseLease(r);
      if (this.store.active.size === 1) await this.cleanup();
      r.state = "released";
      this.store.save(r);
      this.forget(r);
    });
  }
}
