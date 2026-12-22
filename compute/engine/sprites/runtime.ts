import type { Hooks } from "../../contract/machine.ts";
import { SpawnRefused, type Execution, type ProcessHandle, type Size } from "../../contract/index.ts";
import { LeasedProvider, type ComputerOptions } from "../leased.ts";
import type { Reservation } from "../receipts.ts";
import { Api, ApiError, type Access, type Connector, type Spend } from "./api.ts";
import { type AssignedMachine, matches } from "./assigned.ts";
import type { SpriteUsers } from "./users.ts";
import { cleanupGuard } from "./cleanup.ts";
import { largeScript, Session } from "./session.ts";
import type { Bootstrap } from "../bootstrap.ts";
import { exchange, InterruptedExchange, prepare } from "./prepare.ts";
import { exchangeDirectory } from "./directory.ts";
import { stream, type ReplicaSession, type Talk } from "./stream.ts";
export type { Replica } from "../leased.ts";

export type Exchange = (stdin: string, maximum: number) => Promise<Buffer>;
export type Transfer = {
  revision(tree: string): Promise<number>;
  install(directory: string, at: number, send: Exchange): Promise<void>;
  capture(directory: string, at: number, id: string, send: Exchange): Promise<number>;
};
export type PersistentReplica = {
  directory: string;
  source: string;
  install(key: string, at: number, session: ReplicaSession, preload?: boolean): Promise<void>;
  capture(key: string, at: number, id: string, session: ReplicaSession): Promise<number>;
};
type Options = Omit<ComputerOptions, "replica"> &
  (
    | {
        direct: Hooks & { confirm(): Promise<void> };
        scratch: string;
        assigned: AssignedMachine;
        removed(): void;
        replica?: undefined;
        transfer?: undefined;
        spend?: undefined;
      }
    | { replica: ComputerOptions["replica"]; transfer?: undefined; spend?: undefined; assigned?: undefined }
    | { transfer: Transfer; replica?: undefined; spend: Spend; assigned?: undefined }
    | {
        transfer: Transfer;
        replica?: undefined;
        assigned: AssignedMachine;
        removed(): void;
        spend?: undefined;
      }
  ) & {
    access: Access;
    maxRuntimeMs: number;
    connect: Connector;
    persistent?: PersistentReplica;
    scratch?: string;
    users?: SpriteUsers;
    // A trusted managed relay may substitute a verified checkout only
    // for this reservation's private queue key.
    relayDirectory?: (key: string) => string | undefined;
  };

export class SpriteRuntime extends LeasedProvider {
  #api: Api;
  #sessions = new Map<string, Session>();
  #lifetime = new AbortController();
  #transfer?: Transfer;
  #assigned?: AssignedMachine;
  #persistent?: PersistentReplica;
  #scratch?: string;
  #users?: SpriteUsers;
  #relayDirectory?: (key: string) => string | undefined;
  #direct?: Hooks & { confirm(): Promise<void> };
  #removed?: () => void;
  readonly cleanupAttempts?: ReturnType<typeof cleanupGuard>;

  constructor(options: Options) {
    if (options.replica && "reserve" in options.replica)
      throw Error("Sprites cannot verify a native attachment");
    const { access, placement, maxRuntimeMs } = options;
    if (placement.computer.lifetime !== "managed" || placement.computer.capabilities.os !== "linux")
      throw Error("Expected a managed Linux Computer");
    if (!Number.isSafeInteger(maxRuntimeMs) || maxRuntimeMs < 1 || maxRuntimeMs > 2147483647)
      throw Error("Invalid runtime limit");
    const { transfer, persistent, scratch } = options;
    if (
      (scratch !== undefined && (!/^[a-f0-9-]{36}$/.test(scratch) || persistent)) ||
      !!(persistent || scratch) !== !!options.assigned?.reusable
    )
      throw Error("Unexpected replica binding");
    const direct = "direct" in options ? options.direct : undefined;
    super(
      {
        ...options,
        onCapture: direct
          ? async (key) => {
              if (!direct.attached(key)) return;
              if (direct.collecting?.(key) === false) return direct.capture(key);
              // A provider cold stop is the writer barrier, even after exit 7.
              const machine = this.store.machine!;
              await this.#api.cold(machine);
              try {
                await this.#api.ready(machine, true);
                await direct.capture(key);
              } finally {
                await this.#api.cold(machine);
              }
            }
          : options.users
            ? async (key) => {
                const entry = this.store.find("request_key", key);
                const r = entry?.run;
                if (!entry || !r?.exit || !r.supervised || r.lost) throw Error("Missing supervised exit");
                if (!r.reaped) {
                  const reply = await exchange(
                    this.#api,
                    this.store.machine!,
                    "",
                    this.#lifetime.signal,
                    16,
                    { control: "verify", task: r.handle.id },
                  );
                  const text = reply.toString();
                  if (
                    !/^stopped (0|[1-9]\d{0,2})\n$/.test(text) ||
                    (r.exit.kind === "exited" && text !== "stopped " + r.exit.code + "\n")
                  )
                    throw Error("Unconfirmed descendants");
                  r.reaped = true;
                  this.store.save(entry);
                }
                await options.onCapture?.(key);
              }
            : options.onCapture,
        replica: options.replica ?? {
          exclusive: true,
          revision: (tree) => (scratch ? 0 : transfer!.revision(tree)),
          checkpoint: async (_tree, at, id, final) => {
            if (!final || scratch) return at;
            const entry = [...this.store.active.values()].find((r) => r.run?.handle.id === id);
            if (!entry?.run?.exit || entry.run.lost) throw Error("Missing exit receipt");
            if (persistent) {
              try {
                return await persistent.capture(entry.lease.id, at, id, (use) => this.#replica(true, use));
              } catch (error) {
                if (entry.run.reaped) await this.#users?.leave(this.store.source);
                throw error;
              }
            }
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
    if (options.users && (!options.assigned?.reusable || direct)) throw Error("Invalid reservation manager");
    this.#users = options.users;
    this.independent = !!options.users && !!scratch;
    this.#direct = direct;
    this.#transfer = transfer;
    this.#persistent = persistent;
    if (scratch) this.#scratch = "/var/tmp/weave-work-" + scratch;
    if (options.relayDirectory && (!scratch || !options.assigned?.reusable || direct))
      throw Error("Invalid relay");
    this.#relayDirectory = options.relayDirectory;
    this.runtime = maxRuntimeMs;
    this.#assigned = options.assigned;
    if (options.assigned) this.#removed = options.removed;
    if (this.#assigned?.reusable) this.cleanupAttempts = cleanupGuard(options.db);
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
    return this.#assigned
      ? { ...current, terminals: true, sharedMachine: !!this.#assigned.reusable }
      : current;
  }

  override async acquire(execution: Execution) {
    // Never inject bootstrap bytes through an interactive terminal.
    if (execution.program.mode === "terminal" && largeScript(execution.program))
      throw new SpawnRefused("Use a non-interactive command or a script in a Working Tree");
    return super.acquire(execution);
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

  get lost() {
    return [...this.store.active.values()].some((r) => r.run?.lost && !r.run.exit);
  }

  // Recovery is deliberately narrower than normal release. There must be
  // no checkout, confirmed session, terminal, writer or exit to reconcile.
  private lostScratch(key: string) {
    const [entry] = this.store.active.values();
    const machine = this.store.machine;
    const home = this.store.preparedDirectory();
    if (
      this.closed ||
      !this.#scratch ||
      !this.#assigned?.reusable ||
      !machine ||
      machine.deleting ||
      !matches(this.#assigned, machine) ||
      this.store.active.size !== 1 ||
      entry?.request.key !== key ||
      entry.state !== "attached" ||
      entry.request.revision !== 0 ||
      entry.request.program.mode !== "command" ||
      !entry.run?.lost ||
      entry.run.session ||
      entry.run.reservation ||
      entry.run.exit ||
      entry.run.published !== null ||
      typeof home !== "string" ||
      !/^weave-env-[a-f0-9-]{36}$/.test(home) ||
      this.cleanupAttempts?.blocked()
    )
      throw Error("No lost standalone launch");
    return { entry, machine, home };
  }

  async recoverScratch(key: string, commit?: (proof: { lease: string; home: string }) => void) {
    return this.serial(async () => {
      const { entry, machine, home } = this.lostScratch(key);
      if (!commit) return;
      // Read only. This operation may never stop, wake or clean a Sprite.
      await this.#api.assignedCold(machine);
      const next = this.lostScratch(key);
      if (next.entry !== entry || next.machine !== machine || next.home !== home)
        throw Error("Computer changed");
      this.store.releaseLost(entry, () => {
        commit({ lease: entry.lease.id, home });
        this.#users?.forgetStopped(this.store.source);
      });
      this.forget(entry);
    });
  }

  async inspect(id: string) {
    const machine = this.store.machine;
    if (id !== this.placement.computer.id || !machine || machine.deleting) return null;
    await this.#api.lookup(machine);
    return structuredClone(this.placement.computer);
  }

  protected async provision() {
    await this.#direct?.confirm();
    let machine = this.store.machine;
    if (this.#users) {
      // Bind before waking. A lost response must still be releasable.
      this.store.bind(machine ?? { ...this.#assigned! });
      return this.#users.enter(this.store.source);
    }
    if (!machine && this.#assigned) {
      if (this.#assigned.reusable) await this.#api.assignedCold(this.#assigned);
      else await this.#api.fresh(this.#assigned);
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
  protected async prepareEnvironment(step: Bootstrap, recheck: () => Bootstrap) {
    const claim = step.create ? "/bin/mkdir -m 700 " + step.directory + " || exit 1\n" : "";
    const machine = this.store.machine!;
    const signal = AbortSignal.any([this.#lifetime.signal, AbortSignal.timeout(120000)]);
    try {
      await prepare(this.#api, machine, claim + step.script, signal);
    } catch (error) {
      if (!this.#assigned?.reusable || !(error instanceof InterruptedExchange) || signal.aborted) throw error;
      // A cold Sprite can lose its private setup connection. Revalidate
      // identity, spend and authority first. Only a handshake that never
      // received stdin can still deliver setup. Otherwise check the exact
      // recorded marker and pins once, without replaying any scripts.
      await this.#api.ready(machine);
      const check = recheck();
      await prepare(this.#api, machine, error.sent ? check.script : claim + step.script, signal);
    }
    // An exec URL addresses a name. Confirm the same owned, running Sprite
    // still has the expected limits after a potentially long setup.
    await this.#api.ready(machine);
  }
  #workdir(entry: Reservation) {
    const ref = this.#relayDirectory?.(entry.request.key);
    if (ref !== undefined) {
      if (!/^[0-9a-f]{64}$/.test(ref) || entry.request.directory) throw Error("Invalid relay directory");
      return "/var/tmp/compute-" + ref + "/work";
    }
    if (this.#scratch) return this.#scratch;
    if (this.#persistent) return this.#persistent.directory;
    return this.#transfer ? "/var/tmp/weave-work-" + entry.lease.id : "/workspace";
  }
  async #replica<T>(capture: boolean, use: (talk: Talk) => Promise<T>): Promise<T> {
    const machine = this.store.machine!;
    if (this.#users && capture) await this.#users.enter(this.store.source);
    else if (capture) await this.#api.cold(machine);
    try {
      await this.#api.ready(machine, capture);
      const socket = this.#api.connect(machine, { replica: true });
      const result = await stream(socket, this.#persistent!.source, this.#lifetime.signal, use);
      await this.#api.ready(machine);
      return result;
    } finally {
      if (capture && !this.#users) await this.#api.cold(machine);
    }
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
  async *directory(ref: string, request: AsyncIterable<Uint8Array>, current: () => boolean) {
    const machine = this.store.machine;
    if (!machine || !this.#direct || !this.#assigned?.reusable || this.closed || !current())
      throw Error("No assignment");
    await this.#api.ready(machine);
    if (!current()) throw Error("Access revoked");
    yield* exchangeDirectory(
      this.#api.connect(machine, { verifier: ref }),
      request,
      current,
      this.#lifetime.signal,
    );
  }
  // The original command must be proven stopped. Never wake a different
  // machine or interrupt another reservation when retrying delivery.
  resumeFiles<T>(key: string, operation: () => Promise<T>) {
    return this.serial(async () => {
      if (!this.#direct || !this.#assigned?.reusable) throw Error("No assignment");
      const machine = this.store.machine;
      const [entry] = this.store.active.values();
      if (
        !machine ||
        this.store.active.size !== 1 ||
        !entry?.run?.exit ||
        entry.run.lost ||
        entry.request.key !== key
      )
        throw Error("Unconfirmed command outcome");
      await this.#direct.confirm();
      await this.#api.cold(machine);
      try {
        await this.#api.ready(machine, true);
        return await operation();
      } finally {
        await this.#api.cold(machine);
      }
    });
  }
  protected override async materialize(r: Reservation) {
    if (this.#direct?.attached(r.request.key)) return this.#direct.prepare(r.request.key);
    if (this.#relayDirectory?.(r.request.key)) return;
    if (this.#scratch) {
      const path = this.#scratch;
      // The setup helper and command run under the same isolated UID.
      await prepare(
        this.#api,
        this.store.machine!,
        `set -eu
if ! test -e ${path}; then /bin/mkdir -m 700 ${path}; fi
test -d ${path} && ! test -L ${path} && test -O ${path} || exit 1
printf 'weave-ready\\n'
`,
        this.#lifetime.signal,
      );
      return;
    }
    if (this.#persistent)
      return this.#persistent.install(
        r.lease.id,
        r.request.revision,
        (use) => this.#replica(false, use),
        r.request.key.startsWith("attach:"),
      );
    await this.#transfer?.install(this.#workdir(r), r.request.revision, this.#exchange);
  }
  protected async dispatch(r: Reservation, current?: () => boolean) {
    let directory = this.#workdir(r) + (r.request.directory ? "/" + r.request.directory : "");
    if (this.#direct) {
      try {
        const ref = await this.#direct.verify(r.request.key, () => !this.closed && (!current || current()));
        if (ref !== undefined) {
          if (!/^[0-9a-f]{64}$/.test(ref)) throw Error();
          directory = "/var/tmp/compute-" + ref + "/work";
        }
        await this.#api.ready(this.store.machine!);
        this.authorize(current);
      } catch {
        delete r.run;
        this.store.save(r);
        throw new SpawnRefused("Unverified command input");
      }
    }
    if (this.#users) {
      r.run!.supervised = true;
      this.store.save(r);
    }
    const session = this.#track(r);
    await session.open({
      directory,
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

  // Keep the verified replica. Remove only this Environment after
  // publication and proof that the last writer stopped. A missing
  // acknowledgement can repeat this step, never the user's command.
  async #park() {
    const [entry] = this.store.active.values();
    if (
      this.store.active.size !== 1 ||
      entry?.state === "attached" ||
      (entry.run && (entry.run.lost || !entry.run.exit || entry.run.published == null))
    )
      throw Error("Unpublished Computer");
    const home = this.store.preparedDirectory();
    if (home === undefined || entry.cleaned) {
      if (this.#users) await this.#users.leave(this.store.source);
      else await this.#api.cold(this.store.machine!);
    } else {
      if (typeof home !== "string" || !/^weave-env-[a-f0-9-]{36}$/.test(home))
        throw Error("Invalid lease directories");
      const clean = `set -eu
# WEAVE_REMOVE
# Caches can contain read-only directories. No command is running now.
# Only chmod directories in this lease. Never follow symlinks.
/usr/bin/python3 -IS - <<'CLEAN'
import os,stat
for root in ["/var/tmp/${home}"]:
    if os.path.lexists(root) and stat.S_ISDIR(os.lstat(root).st_mode):
        os.chmod(root,0o700)
        for here,dirs,_ in os.walk(root):
            for d in dirs:
                path=os.path.join(here,d)
                if stat.S_ISDIR(os.lstat(path).st_mode): os.chmod(path,0o700)
CLEAN
/bin/rm -rf -- /var/tmp/${home}
printf 'weave-clean\n'
`;
      await this.cleanupAttempts!.run(entry.lease.id, async () => {
        try {
          if (this.#users) await this.#users.enter(this.store.source);
          const result = await (this.#users ? this.#exchange : this.#collect)(clean, 12);
          if (result.toString() !== "weave-clean\n") throw Error("Cleanup not confirmed");
          // Persist before the last-user stop. Losing its acknowledgement
          // must never cost a second wake or another cleanup allowance.
          if (this.#users) {
            entry.cleaned = true;
            this.store.save(entry);
          }
        } finally {
          await this.#users?.leave(this.store.source);
        }
      });
    }
    this.store.bind(null);
  }

  protected async cleanup() {
    const machine = this.store.machine;
    if (machine) {
      if (this.#assigned?.reusable) return this.#park();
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
