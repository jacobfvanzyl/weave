// Node-side provider, explicitly selected by a trusted placement service.
// Each instance owns one logical managed Computer and its private database.
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { SpawnRefused } from "../../../protocol/compute/index.ts";
import type {
  ComputeProvider,
  Execution,
  Lease,
  ProcessHandle,
  Size,
} from "../../../protocol/compute/index.ts";
import { validate } from "../placement.ts";
import type { Placement } from "../placement.ts";
import { Api, ApiError } from "./api.ts";
import type { Access } from "./api.ts";
import { Receipts } from "./receipts.ts";
import type { Reservation } from "./receipts.ts";
import { Session } from "./session.ts";

// Simulated attachment until a machine can verify a PandoFS replica. Publish
// must be idempotent for a given process and checkpoint, including lost replies.
export interface Replica {
  revision(tree: string): number;
  checkpoint(tree: string, base: number, process: string, final: boolean): number;
}

export class SpritesProvider implements ComputeProvider {
  #api: Api;
  #store: Receipts;
  #placement: Placement;
  #replica: Replica;
  #sessions = new Map<string, Session>();
  #runtime: number;
  #closed = false;
  #tail = Promise.resolve();

  constructor(options: {
    access: Access;
    placement: Placement;
    replica: Replica;
    db: DatabaseSync;
    maxRuntimeMs: number;
  }) {
    const { access, placement, replica, db, maxRuntimeMs } = options;
    if (placement.computer.lifetime !== "managed" || placement.computer.capabilities.os !== "linux")
      throw Error("Expected a managed Linux Computer");
    if (!Number.isSafeInteger(maxRuntimeMs) || maxRuntimeMs < 1 || maxRuntimeMs > 2147483647)
      throw Error("Invalid runtime limit");
    this.#runtime = maxRuntimeMs;
    this.#placement = structuredClone(placement);
    this.#replica = replica;
    this.#api = new Api(access, placement.profile);
    this.#store = new Receipts(db, this.#placement, access.organization);
    for (const entry of this.#store.active.values()) {
      if (entry.run && !entry.run.exit && !entry.run.lost) void this.#track(entry).open();
    }
  }

  #track(entry: Reservation) {
    const session = new Session(this.#api, this.#store, entry);
    this.#sessions.set(entry.lease.id, session);
    return session;
  }

  // Serialize lifecycle changes across network awaits. Output and exit
  // notifications continue independently while another lease prepares.
  #serial<T>(fn: () => Promise<T>) {
    const result = this.#tail.then(() => {
      if (this.#closed) throw Error("Provider closed");
      return fn();
    });
    this.#tail = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  async close() {
    this.#closed = true;
    for (const session of this.#sessions.values()) session.close();
    await this.#tail;
  }

  async inspect(id: string) {
    const machine = this.#store.machine;
    if (id !== this.#placement.computer.id || !machine || machine.deleting) return null;
    await this.#api.lookup(machine);
    return structuredClone(this.#placement.computer);
  }

  acquire(execution: Execution) {
    const request = structuredClone(execution);
    return this.#serial(async () => {
      validate(request, this.#placement);
      const prior = this.#store.find("request_key", request.key);
      if (prior) {
        if (!isDeepStrictEqual(prior.request, request)) throw Error("Request key conflict");
        if (prior.state === "released") throw Error("Lease released");
        return { ...prior.lease };
      }
      if (this.#store.machine?.deleting) throw Error("Cleanup pending");
      const lease = { computer: request.computer, id: crypto.randomUUID() };
      this.#store.save({ lease, request, state: "acquired" });
      return { ...lease };
    });
  }

  #lease(lease: Lease) {
    const r = this.#store.find("id", lease.id);
    if (!r || r.lease.computer !== lease.computer) throw Error("Invalid lease");
    return r;
  }

  prepare(lease: Lease) {
    return this.#serial(async () => {
      const r = this.#lease(lease);
      if (r.state === "attached") return;
      if (r.state !== "acquired" && r.state !== "prepared") throw Error("Cannot prepare lease");
      let machine = this.#store.machine;
      if (!machine) {
        machine = { name: "weave-" + crypto.randomUUID(), label: "owner-" + crypto.randomUUID() };
        this.#store.bind(machine);
        try {
          machine.id = await this.#api.create(machine);
        } catch (error) {
          // A rejected create gives us no right to adopt or destroy a namesake.
          if (error instanceof ApiError && [400, 401, 403, 409, 422, 429].includes(error.status))
            this.#store.bind(null);
          throw error;
        }
      } else if (!machine.id) {
        machine.id = (await this.#api.lookup(machine)).id;
      }
      this.#store.bind(machine);
      await this.#api.ready(machine, true);
      r.state = "prepared";
      this.#store.save(r);
    });
  }

  #check(r: Reservation) {
    if (this.#replica.revision(r.request.tree) !== r.request.revision)
      throw new SpawnRefused("Revision unavailable");
  }

  attach(lease: Lease) {
    return this.#serial(async () => {
      const r = this.#lease(lease);
      if (r.state === "attached") return;
      if (r.state !== "prepared") throw Error("Computer not prepared");
      this.#check(r);
      r.state = "attached";
      this.#store.save(r);
    });
  }

  spawn(lease: Lease) {
    return this.#serial(async () => {
      const r = this.#lease(lease);
      if (r.state !== "attached") throw Error("No attachment");
      if (r.run) {
        if (!r.run.session || r.run.lost) throw Error("Unconfirmed process");
        return structuredClone(r.run.handle);
      }
      if ([...this.#store.active.values()].some((other) => other.run?.published === null))
        throw new SpawnRefused("Replica busy");
      try {
        await this.#api.ready(this.#store.machine!, true);
        this.#check(r);
      } catch {
        throw new SpawnRefused("Computer or revision unavailable");
      }
      if (this.#closed) throw new SpawnRefused("Provider closed");
      const handle = { id: crypto.randomUUID(), lease: r.lease };
      r.run = {
        handle,
        exit: null,
        published: null,
        base: r.request.revision,
        deadline: Date.now() + this.#runtime,
      };
      // Write intent before sending argv. With no session ID after a crash,
      // there is no safe recovery path that involves sending argv again.
      this.#store.save(r);
      const session = this.#track(r);
      await session.open("/workspace" + (r.request.directory ? "/" + r.request.directory : ""));
      if (!r.run.session) throw Error("Unconfirmed process");
      return structuredClone(handle);
    });
  }

  async reconcile(key: string) {
    const r = this.#store.find("request_key", key);
    if (!r?.run?.session || r.run.lost) return null;
    const { handle, exit, published } = r.run;
    return structuredClone({ handle, exit, published });
  }

  #process(handle: ProcessHandle) {
    const r = this.#lease(handle.lease);
    if (!r.run || r.run.handle.id !== handle.id) throw Error("Unknown process");
    return r.run;
  }

  async observe(handle: ProcessHandle, cursor: number) {
    const run = this.#process(handle);
    return { ...this.#store.read(handle.id, cursor), exit: structuredClone(run.exit) };
  }

  #live(handle: ProcessHandle) {
    const run = this.#process(handle);
    const session = this.#sessions.get(handle.lease.id);
    if (this.#closed || !session || run.lost || run.exit) throw Error("Process unavailable");
    return session;
  }
  async write(handle: ProcessHandle, bytes: Uint8Array) {
    this.#live(handle).write(bytes);
  }
  async resize(handle: ProcessHandle, size: Size) {
    this.#live(handle).resize(size);
  }
  async cancel(handle: ProcessHandle) {
    if (!this.#process(handle).exit) await this.#live(handle).cancel();
  }

  async checkpoint(handle: ProcessHandle) {
    const run = this.#process(handle);
    if (run.published !== null) return run.published;
    if (!run.exit) this.#live(handle);
    const r = this.#lease(handle.lease);
    run.base = this.#replica.checkpoint(r.request.tree, run.base, handle.id, !!run.exit);
    if (run.exit) run.published = run.base;
    this.#store.save(r);
    return run.base;
  }

  detach(lease: Lease) {
    return this.#serial(async () => {
      const r = this.#lease(lease);
      if (r.state === "released" || r.state === "detached") return;
      if (r.run?.published === null) throw Error("Live or unpublished process");
      r.state = "detached";
      this.#store.save(r);
    });
  }

  release(lease: Lease) {
    return this.#serial(async () => {
      const r = this.#lease(lease);
      if (r.state === "released") return;
      if (r.state === "attached") throw Error("Detach before release");
      const machine = this.#store.machine;
      if (this.#store.active.size === 1 && machine) {
        try {
          const sprite = await this.#api.lookup(machine);
          this.#store.bind({ ...machine, id: sprite.id, deleting: true });
          await this.#api.destroy(machine);
        } catch (error) {
          if (!machine.deleting || !(error instanceof ApiError && error.status === 404)) throw error;
        }
        this.#store.bind(null);
      }
      r.state = "released";
      this.#store.save(r);
      this.#sessions.delete(lease.id);
    });
  }
}
