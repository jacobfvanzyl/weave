import type { ProcessHandle, Size } from "../../../protocol/compute/index.ts";
import { LeasedProvider, type ComputerOptions } from "../leased.ts";
import type { Reservation } from "../receipts.ts";
import { Api, ApiError, type Access, type Connector, type Spend } from "./api.ts";
import { type AssignedMachine, matches } from "./assigned.ts";
import { Session } from "./session.ts";
import type { Bootstrap } from "../bootstrap.ts";
import { exchange, prepare } from "./prepare.ts";
export type { Replica } from "../leased.ts";

export type Exchange = (stdin: string, maximum: number) => Promise<Buffer>;
export type Transfer = {
  revision(tree: string): Promise<number>;
  install(directory: string, at: number, send: Exchange): Promise<void>;
  capture(directory: string, at: number, id: string, send: Exchange): Promise<number>;
};
type Options = Omit<ComputerOptions, "replica"> &
  (
    | { replica: ComputerOptions["replica"]; transfer?: undefined; spend?: undefined; assigned?: undefined }
    | { transfer: Transfer; replica?: undefined; spend: Spend; assigned?: undefined }
    | {
        transfer: Transfer;
        replica?: undefined;
        assigned: AssignedMachine;
        removed(): void;
        spend?: undefined;
      }
  ) & { access: Access; maxRuntimeMs: number; connect: Connector };

export class SpriteRuntime extends LeasedProvider {
  #api: Api;
  #sessions = new Map<string, Session>();
  #lifetime = new AbortController();
  #transfer?: Transfer;
  #assigned?: AssignedMachine;
  #removed?: () => void;

  constructor(options: Options) {
    if (options.replica && "reserve" in options.replica)
      throw Error("Sprites cannot verify a native attachment");
    const { access, placement, maxRuntimeMs } = options;
    if (placement.computer.lifetime !== "managed" || placement.computer.capabilities.os !== "linux")
      throw Error("Expected a managed Linux Computer");
    if (!Number.isSafeInteger(maxRuntimeMs) || maxRuntimeMs < 1 || maxRuntimeMs > 2147483647)
      throw Error("Invalid runtime limit");
    const { transfer } = options;
    super(
      {
        ...options,
        replica: options.replica ?? {
          exclusive: true,
          revision: (tree) => transfer!.revision(tree),
          checkpoint: async (_tree, at, id, final) => {
            if (!final) return at;
            const entry = [...this.store.active.values()].find((r) => r.run?.handle.id === id);
            if (!entry?.run?.exit || entry.run.lost) throw Error("Missing exit receipt");
            return transfer!.capture(
              this.#workdir(entry),
              at,
              id,
              this.#assigned ? this.#collect : this.#exchange,
            );
          },
        },
      },
      access.organization,
    );
    this.#transfer = transfer;
    this.runtime = maxRuntimeMs;
    this.#assigned = options.assigned;
    if (options.assigned) this.#removed = options.removed;
    if (this.#assigned && this.store.machine && !matches(this.#assigned, this.store.machine))
      throw Error("Stored Computer mismatch");
    this.#api = new Api(access, placement.profile, options.connect, options.spend, options.assigned);
    for (const entry of this.store.active.values()) {
      if (entry.run && !entry.run.exit && !entry.run.lost) void this.#track(entry).open();
    }
  }

  override inventory() {
    // One interactive shell may own the entire checkout. Additional
    // viewers use the existing session. There is still only one writer.
    const current = super.inventory();
    return this.#assigned ? { ...current, terminals: true } : current;
  }

  #track(entry: Reservation) {
    const session = new Session(this.#api, this.store, entry);
    this.#sessions.set(entry.lease.id, session);
    return session;
  }

  protected disconnect() {
    this.#lifetime.abort();
    for (const session of this.#sessions.values()) session.close();
  }
  protected forget(r: Reservation) {
    this.#sessions.delete(r.lease.id);
  }

  async inspect(id: string) {
    const machine = this.store.machine;
    if (id !== this.placement.computer.id || !machine || machine.deleting) return null;
    await this.#api.lookup(machine);
    return structuredClone(this.placement.computer);
  }

  protected async provision() {
    let machine = this.store.machine;
    if (!machine && this.#assigned) {
      await this.#api.fresh(this.#assigned);
      machine = { ...this.#assigned };
    } else if (!machine) {
      machine = { name: "weave-" + crypto.randomUUID(), label: "owner-" + crypto.randomUUID() };
      this.store.bind(machine);
      try {
        machine.id = await this.#api.create(machine);
      } catch (error) {
        // A rejected create gives us no right to adopt or destroy a namesake.
        if (error instanceof ApiError && [400, 401, 403, 409, 422, 429].includes(error.status))
          this.store.bind(null);
        throw error;
      }
    } else if (!machine.id) {
      machine.id = (await this.#api.lookup(machine)).id;
    }
    this.store.bind(machine);
    await this.#api.setLimit(machine, () => this.store.bind(machine));
    await this.#api.ready(machine, true);
  }
  protected async ready() {
    await this.#api.ready(this.store.machine!, true);
  }
  protected async prepareEnvironment(step: Bootstrap) {
    const claim = step.create ? "/bin/mkdir -m 700 " + step.directory + " || exit 1\n" : "";
    const machine = this.store.machine!;
    await prepare(this.#api, machine, claim + step.script, this.#lifetime.signal);
    // An exec URL addresses a name. Confirm the same owned, running Sprite
    // still has the expected limits after a potentially long setup.
    await this.#api.ready(machine);
  }
  #workdir(entry: Reservation) {
    return this.#transfer ? "/var/tmp/weave-work-" + entry.lease.id : "/workspace";
  }
  #exchange: Exchange = async (script, limit) => {
    const machine = this.store.machine!;
    await this.#api.ready(machine);
    const bytes = await exchange(this.#api, machine, script, this.#lifetime.signal, limit);
    await this.#api.ready(machine);
    return bytes;
  };
  #collect: Exchange = async (script, limit) => {
    const machine = this.store.machine!;
    await this.#api.cold(machine);
    try {
      await this.#api.ready(machine, true);
      return await this.#exchange(script, limit);
    } finally {
      await this.#api.cold(machine);
    }
  };
  protected override async materialize(r: Reservation) {
    await this.#transfer?.install(this.#workdir(r), r.request.revision, this.#exchange);
  }
  protected async dispatch(r: Reservation) {
    const session = this.#track(r);
    await session.open({
      directory: this.#workdir(r) + (r.request.directory ? "/" + r.request.directory : ""),
      environment: this.environmentDirectory,
    });
    if (!r.run?.session) throw Error("Unconfirmed process");
  }
  #live(handle: ProcessHandle) {
    const run = this.process(handle);
    const session = this.#sessions.get(handle.lease.id);
    if (this.closed || !session || run.lost || run.exit) throw Error("Process unavailable");
    return session;
  }
  async write(handle: ProcessHandle, bytes: Uint8Array) {
    this.#live(handle).write(bytes);
  }
  async resize(handle: ProcessHandle, size: Size) {
    this.#live(handle).resize(size);
  }
  async cancel(handle: ProcessHandle) {
    if (!this.process(handle).exit) await this.#live(handle).cancel();
  }
  protected async renew(entry: Reservation, deadline: number) {
    this.#live(entry.run!.handle).rearm(deadline);
  }

  protected async cleanup() {
    const machine = this.store.machine;
    if (machine) {
      try {
        if (this.#assigned) await this.#api.cold(machine);
        const sprite = await this.#api.lookup(machine);
        this.store.bind({ ...machine, id: sprite.id, deleting: true });
        await this.#api.destroy(machine);
      } catch (error) {
        if (!machine.deleting || !(error instanceof ApiError && error.status === 404)) throw error;
      }
      this.#removed?.();
      this.store.bind(null);
    }
  }
}
