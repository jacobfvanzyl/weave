import type { ProcessHandle, Size } from "../../../protocol/compute/index.ts";
import { LeasedProvider, type ComputerOptions } from "../leased.ts";
import type { Reservation } from "../receipts.ts";
import { Api, ApiError, type Access } from "./api.ts";
import { Session } from "./session.ts";
export type { Replica } from "../leased.ts";

export class SpritesProvider extends LeasedProvider {
  #api: Api;
  #sessions = new Map<string, Session>();

  constructor(options: ComputerOptions & { access: Access; maxRuntimeMs: number }) {
    if ("reserve" in options.replica) throw Error("Sprites cannot verify a native attachment");
    const { access, placement, maxRuntimeMs } = options;
    if (placement.computer.lifetime !== "managed" || placement.computer.capabilities.os !== "linux")
      throw Error("Expected a managed Linux Computer");
    if (!Number.isSafeInteger(maxRuntimeMs) || maxRuntimeMs < 1 || maxRuntimeMs > 2147483647)
      throw Error("Invalid runtime limit");
    super(options, access.organization);
    this.runtime = maxRuntimeMs;
    this.#api = new Api(access, placement.profile);
    for (const entry of this.store.active.values()) {
      if (entry.run && !entry.run.exit && !entry.run.lost) void this.#track(entry).open();
    }
  }

  #track(entry: Reservation) {
    const session = new Session(this.#api, this.store, entry);
    this.#sessions.set(entry.lease.id, session);
    return session;
  }

  protected disconnect() {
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
    if (!machine) {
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
    await this.#api.ready(machine, true);
  }
  protected async ready() {
    await this.#api.ready(this.store.machine!, true);
  }
  protected async dispatch(r: Reservation) {
    const session = this.#track(r);
    await session.open("/workspace" + (r.request.directory ? "/" + r.request.directory : ""));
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

  protected async cleanup() {
    const machine = this.store.machine;
    if (machine) {
      try {
        const sprite = await this.#api.lookup(machine);
        this.store.bind({ ...machine, id: sprite.id, deleting: true });
        await this.#api.destroy(machine);
      } catch (error) {
        if (!machine.deleting || !(error instanceof ApiError && error.status === 404)) throw error;
      }
      this.store.bind(null);
    }
  }
}
