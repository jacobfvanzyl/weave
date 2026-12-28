// Single owner, one private command database per Thread/Working Tree binding.
// The stable registration outlives many executions and physical machines.
import { register } from "../adapters/driver.ts";
import type { Channel } from "../adapters/channel.ts";
import type { Description, Machine, Binding, Workspace, ProgramRequest } from "../contract/machine.ts";
import type { ComputeProfile, Environment } from "../contract/index.ts";
import type { DirectoryAdapter } from "../node/embedding.ts";
import { Compute, type AccessCheck } from "../service.ts";
import type { Database } from "./database.ts";
import { resolveEnvironment } from "./environment.ts";
import { digest } from "./proposal.ts";
import { choose } from "./selection.ts";

export interface Instance extends Pick<Machine, "acquire" | "start" | "read" | "stop" | "close"> {
  lookup: NonNullable<Machine["lookup"]>;
  write: NonNullable<Machine["write"]>;
  resize: NonNullable<Machine["resize"]>;
  channel?: Channel;
  // Return false only with positive evidence that a previous machine is gone.
  exists(): Promise<boolean>;
  destroy(): Promise<void>;
}
export type Template = {
  id: string;
  image: string;
  // Immutable owner route, including the daemon/context and resource caps.
  route: string;
  limits?: { cpus: number; memoryMiB: number };
  capabilities: Description["capabilities"];
  online(): boolean;
  ownership?: { uid: number; gid: number };
  open(instance: string, db: Database): Instance;
};
type Options = {
  db: Database;
  receipts: Database;
  directory: DirectoryAdapter;
  root: string;
  thread: string;
  tree: string;
  project: string;
  defaults: Environment;
  overrides: ReadonlyMap<string, Environment>;
  providers: Template[];
  policy: { computers: string[]; profile: ComputeProfile; idleMs: number; authorize: AccessCheck };
};
type State = {
  instance: string | null;
  generation: number;
  pending: string | null;
  idle: number;
  deleting: number;
};

export function selectSandbox(o: Omit<Options, "db" | "receipts" | "directory">) {
  const { tree, project, defaults, overrides, policy } = o;
  const override = overrides.get(project);
  const image = (override ?? defaults).version;
  const { environment } = resolveEnvironment({
    tree,
    environment: { id: defaults.id, version: defaults.version },
    ...(override && { project: { id: override.id, version: image } }),
  });
  const { computers, profile, idleMs } = policy;
  if (!project || !o.thread || idleMs < 1 || idleMs > 2_147_483_647) throw Error("Invalid Sandbox scope");
  const offers = o.providers
    .filter(
      (p) =>
        computers.includes(p.id) &&
        p.image === image &&
        (profile.maxCpus === undefined || (p.limits && p.limits.cpus <= profile.maxCpus)) &&
        (profile.maxMemoryMiB === undefined || (p.limits && p.limits.memoryMiB <= profile.maxMemoryMiB)) &&
        policy.authorize(p.id, "inspect") &&
        policy.authorize(p.id, "run") &&
        policy.authorize(p.id, "files") &&
        p.online(),
    )
    .map((provider) => ({
      provider,
      availability: "cold" as const,
      price: { runMicros: 0, warmMinuteMicros: 0 },
      placement: {
        tree,
        environment,
        profile,
        computer: { id: provider.id, lifetime: "managed" as const, capabilities: provider.capabilities },
      },
    }));
  const selected = choose({ tree, environment, profile, computers, warmMs: idleMs }, offers, 0, idleMs);
  if (!selected) throw Error("No eligible prepared Sandbox");
  const { placement, provider } = selected.candidate;
  const identity = digest([
    o.thread,
    project,
    tree,
    o.root,
    placement,
    provider.image,
    provider.route,
    provider.limits,
  ]);
  return { identity, environment, provider, placement, name: (override ?? defaults).id };
}

export class Sandbox {
  readonly #options: Options;
  readonly #provider: Template;
  readonly #compute: Compute;
  readonly identity: string;
  readonly environment: Environment;
  readonly name: string;
  readonly computer: string;
  readonly root: string;
  readonly #checks = new Map<string, () => Promise<boolean>>();
  #machine?: Instance;
  #sweeping?: Promise<boolean>;
  #admitting = 0;
  #timer: NodeJS.Timeout;
  #closed = false;
  #closing = false;
  constructor(o: Options) {
    const { identity, environment, provider, name } = selectSandbox(o);
    this.name = name;
    this.identity = identity;
    this.environment = environment;
    this.computer = provider.id;
    this.root = o.root;
    this.#options = o;
    this.#provider = provider;
    const { db, directory, policy } = o;
    db.exec(`CREATE TABLE IF NOT EXISTS sandbox (
      id INTEGER PRIMARY KEY CHECK(id=1), identity TEXT, instance TEXT, generation INTEGER,
      pending TEXT, idle INTEGER, deleting INTEGER);
      CREATE TABLE IF NOT EXISTS sandbox_runs (command TEXT PRIMARY KEY, generation INTEGER)`);
    db.prepare("INSERT OR IGNORE INTO sandbox VALUES(1,?,NULL,0,NULL,0,0)").run(identity);
    if (db.prepare("SELECT identity FROM sandbox").get()?.identity !== identity)
      throw Error("Different Sandbox binding");
    const prior = this.state.instance;
    if (prior) this.#machine = provider.open(prior, db);
    if (provider.ownership) {
      if (!directory.register) throw Error("Missing protected directory transport");
      directory.register(
        provider.id,
        (...args) => this.#current().channel!(...args),
        provider.ownership,
        false,
      );
    }
    const machine: Machine = {
      description: {
        id: provider.id,
        identity,
        capabilities: provider.capabilities,
        lifetime: "managed",
        wake: "on-demand",
        price: { runMicros: 0, warmMinuteMicros: 0 },
        terminal: true,
        directories: true,
      },
      online: () => !this.#closed && provider.online(),
      acquire: () => this.#acquire(),
      start: (l) => this.#current().start(l),
      lookup: (id) => this.#current().lookup(id),
      read: (r) => this.#current().read(r),
      write: (r, b) => this.#current().write(r, b),
      resize: (r, s) => this.#current().resize(r, s),
      stop: (r) => this.#current().stop(r),
      // Driver releases only after a confirmed refusal or the final file
      // receipt has committed. A lost acknowledgement leaves the fence up.
      release: async () => {
        db.prepare("UPDATE sandbox SET pending=NULL,idle=?").run(Date.now());
      },
      close: async () => {
        await this.#machine?.close();
      },
    };
    this.#compute = new Compute({
      db,
      computers: [register(machine, o.receipts)],
      workspace: this.#workspace(directory),
      authorize: policy.authorize,
      pollMs: 15,
    });
    this.#timer = setInterval(() => void this.sweep().catch(() => {}), Math.min(policy.idleMs, 1000));
    this.#timer.unref();
  }
  get state() {
    return this.#options.db
      .prepare("SELECT instance,generation,pending,idle,deleting FROM sandbox")
      .get() as State;
  }
  #current() {
    if (!this.#machine || this.state.deleting) throw Error("Missing Sandbox");
    return this.#machine;
  }
  async #acquire() {
    const { db } = this.#options;
    if (this.state.pending || this.state.deleting) throw Error("Sandbox recovery required");
    if (this.#machine && !(await this.#machine.exists())) {
      await this.#machine.close();
      this.#machine = undefined;
    }
    if (!this.#machine) {
      const instance = crypto.randomUUID();
      db.prepare("UPDATE sandbox SET instance=?, generation=generation+1, idle=?").run(instance, Date.now());
      this.#machine = this.#provider.open(instance, db);
    }
    await this.#machine.acquire();
  }
  #workspace(w: DirectoryAdapter): Workspace {
    // Never reuse a PandoFS baseline after losing the receiving journal.
    const { db } = this.#options;
    const bind = (b: Binding) => {
      const { instance, pending } = this.state;
      if (!instance || pending !== b.id) throw Error("Wrong Sandbox writer");
      return { ...b, identity: digest([b.identity, instance]) };
    };
    return {
      accepts: (d, wk) => wk.kind === "directory" && w.accepts(d, wk),
      prepare: async (b, current) => {
        db.prepare("UPDATE sandbox SET pending=? WHERE pending IS NULL").run(b.id);
        db.prepare("INSERT OR IGNORE INTO sandbox_runs VALUES(?,?)").run(b.id, this.state.generation);
        return w.prepare(bind(b), current);
      },
      verify: async (b, input, current) => {
        const ref = await w.verify(bind(b), input, current);
        if (b.work.kind !== "directory" || !(await this.#checks.get(b.work.reference)?.()) || !current())
          throw Error("Approved revision unavailable");
        this.#checks.delete(b.work.reference);
        return ref;
      },
      refused: async (b) => {
        if (this.state.pending !== b.id) return;
        await w.refused?.(bind(b));
        if (b.work.kind === "directory") this.#checks.delete(b.work.reference);
      },
      capture: async (b, input, current) => w.capture(bind(b), input, current),
      resume: async (b, current, choices) => w.resume(bind(b), current, choices),
    };
  }
  async exec(key: string, program: ProgramRequest, check: () => Promise<boolean>) {
    if (this.#closed || this.#closing || this.#admitting)
      throw Error("Sandbox closed or admitting a command");
    this.#admitting++;
    try {
      await this.#sweeping;
      if (
        this.state.deleting ||
        ((this.state.pending || this.#compute.active()) && !this.#compute.recorded(key))
      )
        throw Error("Sandbox busy");
      const reference = await this.#options.directory.claim(this.root, this.computer, key, false);
      if (!this.#compute.recorded(key)) {
        if (!(await check())) throw Error("Stale approval");
        this.#checks.clear();
        this.#checks.set(reference, check);
      }
      return await this.#compute.exec({
        key,
        computer: this.computer,
        program,
        work: { kind: "directory", reference },
      });
    } finally {
      this.#admitting--;
    }
  }
  // Inspection never enters exec, even if a launch reply was lost.
  generation(id: string) {
    const row = this.#options.db.prepare("SELECT generation FROM sandbox_runs WHERE command=?").get(id);
    return row && Number(row.generation);
  }
  lookup(key: string) {
    return this.#compute.lookup(key);
  }
  request(...args: Parameters<Compute["request"]>) {
    return this.#compute.request(...args);
  }
  resume(...args: Parameters<Compute["resume"]>) {
    return this.#compute.resume(...args);
  }
  sweep(now = Date.now()) {
    if (this.#closed) return Promise.resolve(false);
    return (this.#sweeping ??= this.#reclaim(now).finally(() => {
      this.#sweeping = undefined;
    }));
  }
  async #reclaim(now: number) {
    const { instance, pending, idle } = this.state;
    if (
      !instance ||
      pending ||
      this.#admitting ||
      this.#compute.active() ||
      now - idle < this.#options.policy.idleMs
    )
      return false;
    const { db } = this.#options;
    db.exec("UPDATE sandbox SET deleting=1");
    await this.#machine!.destroy();
    db.exec("UPDATE sandbox SET instance=NULL,deleting=0");
    this.#machine = undefined;
    this.#checks.clear();
    return true;
  }
  async close() {
    if (this.#closed) return;
    if (this.#admitting || this.#closing) throw Error("Sandbox busy");
    this.#closing = true;
    try {
      await this.#sweeping;
      await this.sweep(Number.MAX_SAFE_INTEGER);
      clearInterval(this.#timer);
      this.#closed = true;
      await this.#compute.close();
    } finally {
      this.#closing = false;
    }
  }
}
