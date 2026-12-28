// A local, single-owner embedding of the same Processes, approvals, queue
// and leases as the hosted service. Identity and access are supplied by
// the embedding. An idempotency key is never a credential.
import { z } from "zod";
import type { CommandAction, CommandResult } from "./contract/wire.ts";
import { command, parseCommand, type CommandPort } from "./commands.ts";
import { Processes } from "./processes/index.ts";
import { computerOnly } from "./processes/commands.ts";
import type { Database } from "./engine/database.ts";
import { ComputerPool } from "./engine/pool.ts";
import { resolveEnvironment } from "./engine/environment.ts";
import { digest } from "./engine/proposal.ts";
import type { LeasedProvider } from "./engine/leased.ts";
import type {
  Binding,
  Delivery,
  Hooks,
  Inspect,
  ProgramRequest,
  Registration,
  Work,
  Workspace,
} from "./contract/machine.ts";
import { PublicationConflict } from "./contract/index.ts";
import { execution, filesOnly } from "./engine/resources.ts";

export const running = new Set(["queued", "starting", "running", "stopping", "publishing"]);
const key = z
  .string()
  .min(1)
  .max(256)
  .refine((s) => !!s.trim() && !s.includes("\0") && s.isWellFormed());
const word = z.string().refine((s) => !s.includes("\0") && s.isWellFormed());
const target = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/);
const program = z.union([
  z.strictObject({ argv: z.array(word).min(1).max(2048), pty: z.boolean().optional() }),
  z.strictObject({ script: word.min(1), pty: z.boolean().optional() }),
]);
const work = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("directory"), reference: key, continuous: z.boolean().optional() }),
  z.strictObject({ kind: z.literal("hosted"), tree: target, revision: z.int().positive(), revisionId: key }),
]);
const intentSchema = z.strictObject({ key, computer: target, program, work: work.optional() });
export type Intent = {
  key: string;
  computer: string;
  program: ProgramRequest;
  work?: Work;
};
export type Action = Exclude<
  CommandAction,
  { kind: "inventory" | "attachments" | "attach" | "detach" | "exec" | "handoff" | "extend" }
>;
export type ExecutionReport = Extract<CommandResult, { kind: "execution" }> & { files?: Delivery };
export type AccessCheck = (
  computer: string,
  operation: "inspect" | "run" | "files" | "logs" | "stop" | "terminal" | "control",
  intent?: Readonly<Intent>,
) => boolean;
type Options = {
  db: Database;
  computers: Registration[];
  authorize: AccessCheck;
  workspace?: Workspace;
  budgetMicros?: number;
  pollMs?: number;
};
type Slot = { request: Intent; identity: string; proof: string };
type Entry = Registration & { provider: LeasedProvider };
const scope = computerOnly;

export function script(p: ProgramRequest) {
  if ("script" in p) return p.script;
  if (!p.argv[0] || p.argv[0].startsWith("-")) throw Error("An executable is required");
  return "exec " + p.argv.map((word) => "'" + word.replaceAll("'", "'\\''") + "'").join(" ");
}

export class Compute {
  readonly #db: Database;
  readonly #registry = new Map<string, Entry>();
  readonly #jobs: Processes;
  readonly #pool: ComputerPool;
  // Existing placements and histories never change when a peer joins.
  readonly add: (registration: Registration) => void;
  readonly #options: Options;
  readonly #port: CommandPort;
  readonly #delivering = new Map<string, Promise<Delivery>>();
  constructor(options: Options) {
    this.#options = options;
    this.#db = options.db;
    this.#db.exec(`CREATE TABLE IF NOT EXISTS command_inputs (
      command_key TEXT PRIMARY KEY, intent TEXT NOT NULL, delivery TEXT
    )`);
    this.#db.exec(`CREATE TABLE IF NOT EXISTS command_phases (
      command_key TEXT PRIMARY KEY, preparing INTEGER NOT NULL, verified INTEGER, stopped INTEGER
    )`);
    const hooks: Hooks = {
      program: (k) => this.#slot(k).request.program,
      attached: (k) => !!this.#slot(k).request.work,
      prepare: (k) => this.#prepare(k),
      verify: (k, current) => this.#verify(k, current),
      collecting: (k) =>
        ["ready", "pending"].includes(this.#delivery(k)?.state ?? "") && this.#allowed(this.#slot(k)),
      running: async (k) => {
        const slot = this.#slot(k);
        const w = slot.request.work;
        if (w?.kind === "directory" && w.continuous && this.#allowed(slot))
          await this.#options.workspace?.running?.(this.#binding(k, slot), () => this.#allowed(slot));
      },
      capture: (k) => this.#capture(k),
    };
    this.#pool = new ComputerPool({ db: options.db, computers: [], budgetMicros: options.budgetMicros });
    const identities = new Set<string>();
    this.add = (reg) => {
      const { id, lifetime, capabilities, identity, price } = reg.description;
      if (!identity || this.#registry.has(target.parse(id)) || identities.has(identity))
        throw Error("Duplicate or missing Computer identity");
      const plan = resolveEnvironment({ tree: scope.id, environment: { id: "installed", version: "1" } });
      const placement = {
        computer: { id, lifetime, capabilities },
        tree: scope.id,
        environment: plan.environment,
        profile: { id: "named", trust: "private", requires: {} },
      };
      const provider = reg.open(
        {
          db: reg.db,
          plan,
          placement,
          replica: { exclusive: true, revision: () => 0, checkpoint: (_tree, base) => base },
          onCapture: hooks.capture,
          onUnstarted: (k) => this.#unstarted(k),
        },
        hooks,
      );
      if (provider.inventory().placement.computer.id !== id) throw Error("Wrong Computer registration");
      this.#pool.add({
        provider,
        price,
        online: reg.online,
        lane: reg.independent
          ? (key) => {
              const work = this.#slot(key).request.work;
              return work
                ? digest(["checkout", options.workspace?.ownershipKey?.(work) ?? "exclusive"])
                : key;
            }
          : undefined,
      });
      identities.add(identity);
      this.#registry.set(id, { ...reg, provider });
    };
    for (const reg of options.computers) this.add(reg);
    const route = (id?: string) => (id && this.#registry.get(id)) || undefined;
    this.#jobs = new Processes({
      pool: this.#pool,
      pollMs: options.pollMs ?? 50,
      resources: () => ({
        options: [...this.#registry.values()].map(({ provider }) => {
          const { computer, environment, profile } = provider.inventory().placement;
          return execution(filesOnly("machine", scope.id, scope.name), environment, profile.id, [
            computer.id,
          ])[1];
        }),
      }),
      select: (_caller, r) => (route(r.computer) ? { tree: scope.id, atRevision: 0 } : null),
      policy: () => ({
        resolve: (r) => {
          const entry = route(r.computer);
          if (!entry || !r.key) return null;
          const slot = this.#slot(this.#runKey(r.key));
          if (!this.#allowed(slot) || slot.request.computer !== r.computer) return null;
          const { tree, profile, environment } = entry.provider.inventory().placement;
          return {
            tree,
            grant: slot.proof,
            revision: 0,
            profile,
            environment,
            maxCostMicros: entry.description.price.runMicros,
          };
        },
        current: (op) => {
          const slot = this.#slot(this.#runKey(op.key));
          return (
            slot.proof === op.target.grant &&
            slot.request.computer === op.target.placement?.computer &&
            this.#allowed(slot)
          );
        },
      }),
    });
    this.#port = {
      scope,
      person: (...args) => this.#jobs.person(...args),
      external: async () => {
        throw Error("Unbound client");
      },
      currentRevision: async () => 0,
    };
  }
  #runKey(k: string) {
    return this.#pool.commandKey("person", k);
  }
  #slot(k: string): Slot {
    const row = this.#db.prepare("SELECT intent FROM command_inputs WHERE command_key=?").get(k);
    if (!row) throw Error("Missing approved input");
    return JSON.parse(String(row.intent));
  }
  #delivery(k: string): Delivery | undefined {
    const r = this.#db.prepare("SELECT delivery FROM command_inputs WHERE command_key=?").get(k);
    return r?.delivery ? JSON.parse(String(r.delivery)) : undefined;
  }
  #save(k: string, d: Delivery) {
    this.#db.prepare("UPDATE command_inputs SET delivery=? WHERE command_key=?").run(JSON.stringify(d), k);
  }
  #allowed({ request: r, identity }: Slot) {
    const id = r.computer;
    const reg = this.#registry.get(id);
    const can = this.#options.authorize;
    return (
      !!reg &&
      reg.description.identity === identity &&
      can(id, "run", r) &&
      (!r.program.pty || (reg.description.terminal && can(id, "terminal", r))) &&
      (!r.work ||
        (reg.description.directories &&
          can(id, "files", r) &&
          !!this.#options.workspace?.accepts(reg.description, r.work)))
    );
  }
  #binding(k: string, slot: Slot): Binding {
    const command = this.#jobs.store.prior("person", slot.request.key);
    if (!command?.approved || command.op.target.grant !== slot.proof || !slot.request.work)
      throw Error("No authorization");
    return {
      id: command.info.id,
      key: k,
      computer: slot.request.computer,
      identity: slot.identity,
      work: slot.request.work,
    };
  }
  // Access, connectivity or cancellation can change between preparation
  // and launch. The provider detaches only once it knows no start was sent.
  // A lost start reply retains its run record and cannot take this path.
  async #unstarted(k: string) {
    const d = this.#delivery(k);
    if (!d || !["preparing", "ready"].includes(d.state)) return;
    await this.#options.workspace?.refused?.(this.#binding(k, this.#slot(k)));
    this.#save(k, { ...d, state: "blocked" });
  }
  async #prepare(k: string) {
    const slot = this.#slot(k);
    if (!slot.request.work) return;
    if (!this.#allowed(slot)) throw Error("Access revoked");
    this.#db
      .prepare("INSERT OR IGNORE INTO command_phases(command_key,preparing) VALUES(?,?)")
      .run(k, Date.now());
    this.#save(k, { state: "preparing" });
    try {
      const d = await this.#options.workspace!.prepare(this.#binding(k, slot), () => this.#allowed(slot));
      this.#save(k, d);
      if (d.state !== "ready" || !d.input || !this.#allowed(slot)) throw Error("Directory unavailable");
    } catch (error) {
      await this.#unstarted(k);
      throw error;
    }
  }
  async #verify(k: string, current: () => boolean) {
    const slot = this.#slot(k);
    if (!slot.request.work) {
      if (!current() || !this.#allowed(slot)) throw Error("Grant unavailable");
      return;
    }
    const d = this.#delivery(k);
    if (!d?.input || d.state !== "ready") throw Error("Directory unavailable");
    try {
      if (!current() || !this.#allowed(slot)) throw Error("Grant unavailable");
      const ref = await this.#options.workspace!.verify(
        this.#binding(k, slot),
        d.input,
        () => current() && this.#allowed(slot),
      );
      if (!ref || !current() || !this.#allowed(slot)) throw Error("Stale input");
      this.#db
        .prepare("UPDATE command_phases SET verified=? WHERE command_key=? AND verified IS NULL")
        .run(Date.now(), k);
      return ref;
    } catch (error) {
      await this.#unstarted(k);
      throw error;
    }
  }
  async #deliver(k: string, resume: boolean, choices?: Record<string, "local" | "remote">) {
    const prior = this.#delivering.get(k);
    if (prior) {
      if (choices) throw Error("Delivery in progress");
      return prior;
    }
    const next = this.#transfer(k, resume, choices).finally(() => this.#delivering.delete(k));
    this.#delivering.set(k, next);
    return next;
  }
  async #transfer(k: string, resume: boolean, choices?: Record<string, "local" | "remote">) {
    const slot = this.#slot(k);
    const d = this.#delivery(k);
    if (!d?.input) throw Error("Missing input receipt");
    if (d.state === "unchanged" || d.state === "applied" || (!resume && d.state === "secured")) return d;
    const binding = this.#binding(k, slot);
    const adapter = this.#options.workspace!;
    const current = () => this.#allowed(slot);
    if (!current()) {
      this.#save(k, { ...d, state: "blocked" });
      throw Error("Delivery authorization unavailable");
    }
    if (!resume && ["conflict", "blocked"].includes(d.state)) return d;
    let result: Delivery;
    try {
      const retry = () => adapter.resume(binding, current, choices);
      const hosted = this.#registry.get(binding.computer)?.resumeFiles;
      result = !resume
        ? await adapter.capture(binding, d.input, current)
        : hosted && d.state !== "secured"
          ? await hosted(k, retry)
          : await retry();
    } catch (error) {
      if (!resume && d.state === "pending") {
        this.#save(k, { ...d, state: "blocked" });
        throw new PublicationConflict();
      }
      this.#save(k, { ...d, state: resume ? d.state : "pending" });
      throw error;
    }
    if (
      ["secured", "applied", "unchanged"].includes(result.state) &&
      (!result.root ||
        (result.state === "unchanged" && result.root !== d.input) ||
        (slot.request.work?.kind === "hosted" && !result.published))
    )
      throw Error("Missing delivery proof");
    if (result.input && result.input !== d.input) throw Error("Wrong delivery receipt");
    const merged = { ...d, ...result };
    if (merged.state !== "conflict") {
      delete merged.conflicts;
      delete merged.variants;
    }
    this.#save(k, merged);
    return merged;
  }
  async #capture(k: string) {
    if (!this.#slot(k).request.work) return;
    this.#db
      .prepare("UPDATE command_phases SET stopped=? WHERE command_key=? AND stopped IS NULL")
      .run(Date.now(), k);
    const d = await this.#deliver(k, false);
    if (!["applied", "unchanged", "secured"].includes(d.state)) throw new PublicationConflict();
  }
  list() {
    return [...this.#registry.keys()]
      .filter((id) => this.#options.authorize(id, "inspect"))
      .map((id) => this.inspect(id));
  }
  inspect(id: string): Inspect {
    const reg = this.#registry.get(id);
    if (!reg || !this.#options.authorize(id, "inspect")) throw Error("Computer unavailable");
    const { identity: _, ...descriptor } = structuredClone(reg.description);
    const permissions = (["inspect", "run", "files", "logs", "stop", "terminal", "control"] as const).filter(
      (action) =>
        this.#options.authorize(id, action) &&
        ((action !== "terminal" && action !== "control") || descriptor.terminal) &&
        (action !== "files" || (descriptor.directories && !!this.#options.workspace)),
    );
    return {
      ...descriptor,
      available: reg.online(),
      // An active command only excludes a second writer on its own path.
      busy: !reg.independent && reg.provider.inventory().busy,
      permissions,
      remainingMicros: Math.max(0, (this.#options.budgetMicros ?? 0) - this.#pool.spentMicros),
    };
  }
  async lookup(key: string) {
    const job = this.#jobs.store.prior("person", key);
    if (!job?.approved) return;
    return this.request({ kind: "output", id: job.info.id });
  }
  recorded(key: string) {
    return !!this.#jobs.store.prior("person", key);
  }
  async exec(raw: Intent, waitMs = 0): Promise<ExecutionReport> {
    const request = intentSchema.parse(raw);
    const id = request.computer;
    const reg = this.#registry.get(id);
    if (!reg) throw Error("Unknown Computer");
    const { identity } = reg.description;
    const slot = { request, identity, proof: digest([identity, request]) };
    if (!this.#allowed(slot)) throw Error("Unsupported command or permission denied");
    const launch = parseCommand({
      kind: "exec",
      computer: id,
      command: script(request.program),
      pty: request.program.pty,
      key: request.key,
      waitMs,
    });
    if (launch.kind !== "exec") throw Error();
    const k = this.#runKey(request.key);
    if (!this.recorded(request.key)) {
      if (!reg.online()) throw Error("Computer offline");
      if (this.inspect(id).remainingMicros < reg.description.price.runMicros) throw Error("Budget exhausted");
    }
    this.#db
      .prepare("INSERT OR IGNORE INTO command_inputs(command_key,intent) VALUES(?,?)")
      .run(k, JSON.stringify(slot));
    if (this.#slot(k).proof !== slot.proof) throw Error("Conflicting request key");
    const result = await command(this.#port, launch);
    if (result.kind !== "execution") throw Error("Command unavailable");
    return this.#report(result);
  }
  #check(id: string, what: Parameters<AccessCheck>[1]) {
    const job = this.#jobs.store.read(id);
    const k = this.#runKey(job.op.key);
    const slot = this.#slot(k);
    if (
      slot.proof !== job.op.target.grant ||
      this.#registry.get(job.info.computer)?.description.identity !== slot.identity ||
      !this.#options.authorize(job.info.computer, what, slot.request)
    )
      throw Error("Command unavailable");
    return { k, slot, job };
  }
  #report(result: ExecutionReport): ExecutionReport {
    const { k, slot } = this.#check(result.info.id, "inspect");
    if (result.output.length) this.#check(result.info.id, "logs");
    const d = this.#options.authorize(slot.request.computer, "files", slot.request)
      ? this.#delivery(k)
      : undefined;
    if (d) {
      // Separate process time from the subsequent file transfer, approval,
      // conflict resolution and optional publication. Retries cannot extend it.
      const times = this.#db
        .prepare("SELECT preparing,verified,stopped FROM command_phases WHERE command_key=?")
        .get(k);
      if (times?.verified != null) {
        d.readyMs = Math.max(0, Number(times.verified) - Number(times.preparing));
        if (times.stopped != null)
          d.executionMs = Math.max(0, Number(times.stopped) - Number(times.verified));
      }
    }
    const work = slot.request.work;
    const info = { ...result.info };
    if (work?.kind === "hosted" && this.#options.authorize(slot.request.computer, "files", slot.request)) {
      info.tree = work.tree;
      info.revision = work.revision;
      info.published = d?.published?.revision ?? null;
    }
    return { ...result, info, ...(d ? { files: d } : {}) };
  }
  async request(raw: Action): Promise<CommandResult | ExecutionReport> {
    const a = parseCommand(raw);
    if (a.kind === "commands") {
      const result = await command(this.#port, a);
      if (result.kind !== "commands") throw Error();
      result.commands = result.commands.flatMap((c) => {
        // One retired registration or narrowed permission must not suppress
        // unrelated history. Use the original command scope as for status.
        const reg = this.#registry.get(c.computer);
        if (!reg || !this.#options.authorize(c.computer, "inspect")) return [];
        const { request, identity } = this.#slot(this.#runKey(this.#jobs.store.read(c.id).op.key));
        if (identity !== reg.description.identity || !this.#options.authorize(c.computer, "inspect", request))
          return [];
        const { info, files } = this.#report({
          kind: "execution",
          info: c,
          output: [],
          gap: false,
          next: 0,
          screen: null,
        });
        return [{ ...info, ...(files ? { files } : {}) }];
      });
      return result;
    }
    if (!("id" in a) || a.kind === "handoff" || a.kind === "extend") throw Error("Unsupported operation");
    this.#check(
      a.id,
      a.kind === "output"
        ? "logs"
        : a.kind === "stop"
          ? "stop"
          : a.kind === "input" || a.kind === "resize"
            ? "control"
            : "inspect",
    );
    const r = await command(this.#port, a);
    if (r.kind !== "execution") throw Error("Command unavailable");
    return this.#report(r);
  }
  async resume(id: string, choices?: Record<string, "local" | "remote">) {
    const { k, slot, job } = this.#check(id, "inspect");
    const d = this.#delivery(k);
    if (choices) {
      const variants = d?.variants;
      if (
        !variants?.length ||
        variants.length !== Object.keys(choices).length ||
        variants.some((v) => choices[v.id] !== "local" && choices[v.id] !== "remote")
      )
        throw Error("Conflict selection has changed");
    }
    if (
      d?.input &&
      job.info.startedAt != null &&
      ["secured", "conflict", "blocked", "pending"].includes(d.state) &&
      ((job.receipt && job.info.state !== "unknown") ||
        job.info.state === "conflict" ||
        job.info.state === "publishing")
    ) {
      this.#check(id, "files");
      if (!this.#allowed(slot)) throw Error("Grant or destination unavailable");
      await this.#deliver(k, true, choices);
    }
    await this.tick();
    return this.request({ kind: "status", id });
  }
  async discard(id: string, root: string) {
    const { k, slot, job } = this.#check(id, "files");
    const d = this.#delivery(k),
      adapter = this.#options.workspace;
    const current = () => this.#allowed(slot);
    if (
      !job.receipt ||
      job.info.state === "unknown" ||
      !adapter?.discard ||
      !current() ||
      this.#delivering.has(k) ||
      !["secured", "discarded", "conflict"].includes(d?.state ?? "") ||
      !d?.root ||
      d.root !== root
    )
      throw Error("No matching temporary return");
    if (d.state !== "discarded") {
      const release = adapter
        .discard(this.#binding(k, slot), root, current)
        .then((v) => {
          if (v.state !== "discarded" || v.root !== root) throw Error("Missing discard receipt");
          this.#save(k, v);
          return v;
        })
        .finally(() => this.#delivering.delete(k));
      this.#delivering.set(k, release);
      await release;
    }
    return this.request({ kind: "status", id });
  }
  active() {
    return this.#jobs.store.active(Date.now()).length > 0 || this.#delivering.size > 0;
  }
  async tick() {
    await this.#jobs.tick();
    await this.#pool.sweep();
  }
  async close() {
    await this.#jobs.close();
    await this.#pool.close();
    for (const r of this.#registry.values()) await r.provider.close();
  }
}
