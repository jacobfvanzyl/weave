// Bridge detached machine sessions to the same durable leases used by
// existing installations. Only the transport understands the upstream IDs.
import { isDeepStrictEqual } from "node:util";
import { SpawnRefused, type ProcessHandle, type Size } from "../contract/index.ts";
import type { Hooks, Machine, Registration, Remote } from "../contract/machine.ts";
import type { Database } from "../engine/database.ts";
import { LeasedProvider, type ComputerOptions } from "../engine/leased.ts";
import { checkSize } from "../engine/placement.ts";
import type { Reservation } from "../engine/receipts.ts";

export function register(machine: Machine, db: Database): Registration {
  const description = structuredClone(machine.description);
  if (description.terminal && !(machine.write && machine.resize)) throw Error("Incomplete terminal support");
  const online = () => isDeepStrictEqual(description, machine.description) && machine.online();
  return {
    description,
    db,
    online,
    independent: !!machine.forCommand,
    open: (options, hooks) => new Driver(options, machine, hooks, online),
  };
}

function validate(remote: Remote) {
  if (!remote.process || ![remote.stdout, remote.stderr].every((n) => Number.isSafeInteger(n) && n >= 0))
    throw Error("Invalid machine receipt");
  return remote;
}

class Driver extends LeasedProvider {
  readonly #machine: Machine;
  readonly #hooks: Hooks;
  readonly #available: () => boolean;
  constructor(options: ComputerOptions, machine: Machine, hooks: Hooks, available: () => boolean) {
    super(options, machine.description.identity);
    this.#machine = machine;
    this.independent = !!machine.forCommand;
    this.#hooks = hooks;
    this.#available = available;
    this.runtime = machine.description.maxRuntimeMs ?? 0;
  }
  override inventory() {
    return { ...super.inventory(), terminals: this.#machine.description.terminal };
  }
  async inspect(id: string) {
    return this.placement.computer.id === id && this.#available()
      ? structuredClone(this.placement.computer)
      : null;
  }
  #bound(key: string) {
    return this.#machine.forCommand?.(key) ?? this.#machine;
  }
  #owner(handle: ProcessHandle) {
    return this.#bound(this.store.find("id", handle.lease.id)!.request.key);
  }
  protected async provision(entry: Reservation) {
    await this.ready();
    await this.#bound(entry.request.key).acquire();
  }
  protected async prepareEnvironment() {
    // This adapter runs in the existing installation, with no setup scripts.
  }
  protected async ready() {
    if (!this.#available()) throw new SpawnRefused("Computer unavailable");
  }
  protected override async materialize(entry: Reservation) {
    await this.#hooks.prepare(entry.request.key);
  }
  protected async dispatch(entry: Reservation, current?: () => boolean) {
    const run = entry.run!;
    const key = entry.request.key;
    let directory: string | undefined;
    try {
      directory = await this.#hooks.verify(key, () => this.#available() && (!current || current()));
      await this.ready();
      this.authorize(current);
    } catch {
      delete entry.run;
      this.store.save(entry);
      throw new SpawnRefused("Unverified command input");
    }
    const program = entry.request.program;
    const request = this.#hooks.program(key);
    const remote = await this.#bound(key).start({
      ...request,
      id: run.handle.id,
      directory,
      ...(entry.request.limitMs ? { deadline: run.deadline } : {}),
      ...(program.mode === "terminal" ? { size: program.size } : {}),
    });
    run.remote = validate(remote);
    run.session = remote.process;
    this.store.save(entry);
  }
  protected override async refresh(entry: Reservation) {
    const run = entry.run!;
    if (!run.remote) {
      const recovered = await this.#bound(entry.request.key).lookup?.(run.handle.id);
      if (!recovered) return;
      run.remote = validate(recovered);
      run.session = run.remote.process;
      this.store.save(entry);
    }
    // Polling also reattaches the optional watcher after a controller restart.
    // A failed watcher cannot hide an exit or trigger a second dispatch.
    if (!run.exit && !run.lost) await this.#hooks.running?.(entry.request.key).catch(() => {});
    const previous = run.remote;
    const page = await this.#bound(entry.request.key).read({ ...previous });
    const next = validate(page.next);
    if (
      next.process !== previous.process ||
      next.history !== previous.history ||
      next.stdout < previous.stdout ||
      next.stderr < previous.stderr ||
      (!page.gap &&
        next.stdout + next.stderr - previous.stdout - previous.stderr !==
          page.output.reduce((s, o) => s + o.bytes.length, 0))
    )
      throw Error("Inconsistent machine replay");
    // Cursor and output commit together. A restart cannot replay a page
    // under the following cursor, even when the streams are interleaved.
    const updated = {
      ...run,
      remote: next,
      ...(page.exit ? { exit: page.exit } : {}),
      ...(page.lost ? { lost: true } : {}),
      ...(page.gap ? { gap: true } : {}),
    };
    this.store.frame(entry, updated, page.output);
  }
  protected override async releaseLease(entry: Reservation) {
    if (this.independent) await this.#bound(entry.request.key).release();
  }
  protected async cleanup() {
    if (!this.independent) await this.#machine.release();
  }
  protected disconnect() {
    return this.#machine.close();
  }
  #remote(handle: ProcessHandle) {
    const run = this.process(handle);
    if (run.exit || !run.remote || run.lost) throw Error("No active command");
    return structuredClone(run.remote);
  }
  write(handle: ProcessHandle, data: Uint8Array) {
    return this.serial(async () => {
      const m = this.#owner(handle);
      if (!m.write) throw Error("No terminal");
      await m.write(this.#remote(handle), data);
    });
  }
  resize(handle: ProcessHandle, size: Size) {
    checkSize(size);
    return this.serial(async () => {
      const m = this.#owner(handle);
      if (!m.resize) throw Error("No terminal");
      await m.resize(this.#remote(handle), size);
    });
  }
  cancel(handle: ProcessHandle) {
    return this.serial(async () => {
      const run = this.process(handle);
      if (run.exit || run.cancelling) return;
      const remote = this.#remote(handle);
      await this.#owner(handle).stop(remote);
      run.cancelling = true;
      this.store.save(this.store.find("id", handle.lease.id)!);
    });
  }
}
