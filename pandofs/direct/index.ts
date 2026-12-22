// Optional composition root. The command package knows only Workspace and
// opaque handles. Only the local owner can configure verifiers and peer routes.
import { realpathSync, watch } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { dirname, isAbsolute, join } from "node:path";
import { continuousSync } from "@pandofs/contracts/continuous";
import type { Binding, Delivery, Description, Work, Workspace } from "../../compute/contract/machine.ts";
import {
  allowed,
  check,
  destination,
  folder,
  hash,
  helper,
  id,
  rootID,
  type Guard,
  type Peer,
} from "./helper.ts";
import { authorized, inspect, select, unchanged } from "./selection.ts";
import {
  Conflict,
  Replan,
  endpoint,
  exact,
  transfer,
  type Connection,
  type Recovery,
  type Target,
  type Choices,
} from "./transfer.ts";
import { client, listener } from "./connected.ts";
import type { Channel } from "../../compute/adapters/channel.ts";
import { pathToFileURL } from "node:url";
import { HostedDirectory, Advanced, type Repositories } from "./hosted.ts";
import { State, type Run } from "./state.ts";

export type { Recovery, Choices, Peer };
export type MachineFolder = {
  open: (pair: string, scope: string, current: Guard, key: string) => Peer;
  ownership?: { uid: number; gid: number };
  // A non-retaining provider requires independently recoverable storage.
  disposable?: boolean;
  continuous?: boolean;
};
export type Setup = {
  home: string;
  db: DatabaseSync;
  binary: string;
  local: string[];
  machine?: (computer: string) => MachineFolder | undefined;
  available?: (b: Binding) => boolean;
  recovery?: Recovery;
  pollMs?: number;
  assignedVerifier?: boolean;
  repositories?: Repositories;
};
export class Direct implements Workspace {
  readonly #state: State;
  readonly #active = new Map<string, ReturnType<typeof continuousSync<void>>>();
  readonly #verified = new Map<string, { computer: string; root: string; identity: string }>();
  readonly #options: Setup;
  readonly #machines = new Map<string, MachineFolder>();
  get supportsAssignedVerifier() {
    return this.#options.assignedVerifier === true;
  }
  register(id: string, channel: Channel, ownership?: { uid: number; gid: number }, continuous = !ownership) {
    check(!this.#machines.has(id));
    this.#machines.set(id, {
      open: (pair, scope, current, key) =>
        client((ref, body, allowed) => channel(ref, body, allowed, key), pair, current),
      ownership,
      continuous,
    });
  }
  #machine(computer: string) {
    return this.#options.machine?.(computer) ?? this.#machines.get(computer);
  }
  constructor(options: Setup) {
    this.#options = options;
    this.#state = new State(options.db, options.home);
  }
  async claim(path: string, computer: string, key: string, continuous: boolean) {
    check(isAbsolute(path));
    const source = inspect(path);
    for (const d of [this.#options.home, this.#options.binary]) {
      check(
        d !== source.root && !d.startsWith(source.root + "/") && !source.root.startsWith(d + "/"),
        "Cannot select Compute state or an ancestor",
      );
    }
    return this.#state.register(key, { source, computer, continuous });
  }
  ownershipKey(work: Work) {
    return work.kind === "directory"
      ? hash(this.#state.claim(work.reference).source.root)
      : hash("hosted:" + work.tree);
  }
  accepts(d: Description, w: Work) {
    if (!d.directories) return false;
    if (w.kind === "hosted") {
      if (!this.#options.repositories?.has(w.tree)) return false;
      const m = this.#machine(d.id);
      return this.#options.local.includes(d.id) || (!!m && !m.disposable);
    }
    if (!id(w.reference)) return false;
    try {
      const a = this.#state.claim(w.reference);
      if (a.computer !== d.id || a.continuous !== !!w.continuous) return false;
      if (this.#options.local.includes(d.id)) return true;
      const m = this.#machine(d.id);
      return !!m && (!m.disposable || !!this.#options.recovery) && (!a.continuous || !!m.continuous);
    } catch {
      return false;
    }
  }
  directory(computer: string, reference: string) {
    const v = this.#verified.get(reference);
    check(v && v.computer === computer && rootID(v.root) === v.identity, "Unverified working directory");
    this.#verified.delete(reference);
    return v.root;
  }
  #connect(r: Run, current: Guard, live = false, choices?: Choices): Connection {
    const o = this.#options,
      s = r.claim.source;
    const offline = o.available?.(r.binding) === false;
    const local = o.local.includes(r.binding.computer);
    const machine = local ? undefined : this.#machine(r.binding.computer);
    const source = (): Target => {
      allowed(current);
      check(!offline && o.available?.(r.binding) !== false, "Source unavailable");
      const data = select(s);
      return {
        ...data,
        live: true,
        peer: helper(o.binary, folder(s.root, join(dirname(s.root), ".weave-sync-" + r.pair)), current),
      };
    };
    const target = (): Target => {
      allowed(current);
      if (local) {
        if (!r.copy) {
          r.copy = destination(o.home, r.pair);
          this.#state.save(r);
        }
        return { peer: helper(o.binary, r.copy, current), live };
      }
      check(machine, "No verified peer");
      return { peer: machine.open(r.pair, r.scope, current, r.binding.key), live };
    };
    return {
      source,
      destination: target,
      current,
      scope: r.scope,
      pair: r.pair,
      authorize(paths, removed, bases) {
        if (!offline) authorized(s, [...paths, ...removed, ...bases]);
      },
      save: () => this.#state.save(r),
      freshReceipt: !!machine?.ownership,
      offline,
      recovery: machine?.disposable ? o.recovery : undefined,
      choices,
    };
  }
  #hosted(r: Run, current: Guard) {
    return new HostedDirectory(
      this.#options.binary,
      this.#options.repositories!,
      r.binding,
      r.claim.source,
      current,
    );
  }
  async #leg(
    r: Run,
    c: Connection,
    from: "left" | "right",
    advance = false,
    retries = 2,
  ): Promise<string | undefined> {
    if (r.leg?.done && !advance) return r.leg.plan!.root;
    if (!r.leg || r.leg.done) {
      r.leg = { operation: hash(r.binding.id + "/" + ++r.serial), base: r.base, from, transferred: 0 };
      c.save();
    }
    const leg = r.leg;
    check(leg.from === from);
    let root: string;
    try {
      root = await transfer(c, leg);
    } catch (e) {
      if (!(e instanceof Replan)) throw e;
      delete r.leg;
      c.save();
      if (!retries) throw e;
      return this.#leg(r, c, from, false, retries - 1);
    }
    if (!leg.done) return;
    r.base = root;
    const k = from === "left" ? "transferred" : "returned";
    r.delivered[k] = (r.delivered[k] ?? 0) + leg.transferred;
    c.save();
    return root;
  }
  async prepare(b: Binding, current: Guard) {
    allowed(current);
    const a =
      b.work.kind === "hosted"
        ? { source: HostedDirectory.source(this.#options.home, b), computer: b.computer, continuous: false }
        : this.#state.claim(b.work.reference);
    check(
      a.computer === b.computer &&
        a.continuous === (b.work.kind === "directory" && !!b.work.continuous) &&
        unchanged(a.source),
    );
    const r = this.#state.start(b, a);
    if (r.phase !== "preparing") {
      check(r.phase === "ready");
      return r.delivered;
    }
    const start = performance.now();
    if (b.work.kind === "hosted" && !r.hydrated) {
      await this.#hosted(r, current).hydrate();
      r.hydrated = true;
      this.#state.save(r);
    }
    this.#state.mark(r);
    const c = this.#connect(r, current);
    const input = await this.#leg(r, c, "left");
    check(input);
    const ownership = this.#machine(b.computer)?.ownership;
    if (ownership) {
      const t = c.destination();
      const h = await t.peer.run({
        ...endpoint(c, r.leg!.operation, "right", input, t),
        kind: "handover",
        base: input,
        expectedRoot: input,
        quiescent: true,
        ...ownership,
      });
      check(
        h.state === "applied" &&
          h.root === input &&
          h.ownership?.uid === ownership.uid &&
          h.ownership.gid === ownership.gid,
      );
      r.ownership = ownership;
    }
    r.phase = "ready";
    Object.assign(r.delivered, { input, state: "ready", readyMs: Math.round(performance.now() - start) });
    c.save();
    return r.delivered;
  }
  async verify(b: Binding, input: string, current: Guard) {
    allowed(current);
    const r = this.#state.row(b);
    check(r && r.phase === "ready" && r.base === input && input === r.delivered.input);
    const c = this.#connect(r, current);
    const leg = r.leg!;
    const source = c.source(),
      destination = c.destination();
    const verified = await Promise.allSettled([
      exact(c, leg.operation, "left", input, source),
      exact(c, leg.operation, "right", input, destination),
    ]);
    for (const v of verified) if (v.status === "rejected") throw v.reason;
    if (b.work.kind === "hosted") await this.#hosted(r, current).verify();
    allowed(current);
    check(unchanged(r.claim.source));
    r.phase = "in-use";
    delete r.leg;
    c.save();
    if (r.copy) this.#verified.set(r.pair, { ...r.copy, computer: b.computer });
    return r.pair;
  }
  // Called only after a verified start. The scheduler never runs until the
  // frozen launch barrier has passed. Polling still runs if watches fail.
  async running(b: Binding, current: Guard) {
    if (b.work.kind !== "directory" || !b.work.continuous || this.#active.has(b.id)) return;
    const r = this.#state.row(b);
    check(r?.phase === "in-use");
    const root = r.claim.source.root;
    this.#active.set(
      b.id,
      continuousSync<void>({
        pollMs: this.#options.pollMs ?? 1500,
        subscribe: (notify) => {
          const epoch = crypto.randomUUID();
          let sequence = 0;
          const w = watch(root, { recursive: true, persistent: false }, (event, path) =>
            notify({
              epoch,
              sequence: ++sequence,
              paths: path ? [path] : [],
              gap: !path || event === "rename",
            }),
          );
          w.on("error", () => notify({ epoch, sequence: ++sequence, gap: true }));
          return () => w.close();
        },
        synchronize: async () => {
          const c = this.#connect(r, current, true);
          check(!c.offline);
          if (r.leg && !r.leg.done) await this.#leg(r, c, r.leg.from);
          await this.#leg(r, c, "right", true);
          await this.#leg(r, c, "left", true);
        },
        onError: () => {
          /* The saved leg is retried by polling or final delivery. */
        },
      }),
    );
  }
  async #stop(b: Binding) {
    await this.#active.get(b.id)?.stop();
    this.#active.delete(b.id);
  }
  async close() {
    await Promise.all([...this.#active.values()].map((x) => x.stop()));
    this.#active.clear();
  }
  async refused(b: Binding) {
    const r = this.#state.row(b);
    if (!r) return;
    check(!this.#active.has(b.id) && ["preparing", "ready", "in-use", "aborted"].includes(r.phase));
    // A partial input has no command edits. Preserve both journals, stop
    // reusing an uncertain pair, and unblock the caller's directory.
    r.phase = "aborted";
    this.#verified.delete(r.pair);
    this.#state.save(r);
  }
  async discard(b: Binding, root: string, current: Guard): Promise<Delivery> {
    allowed(current);
    const r = this.#state.row(b);
    check(r?.leg?.stored && r.leg.released && !r.leg.applied && r.leg.stored.root === root);
    const { stored } = r.leg;
    const recovery = this.#options.recovery;
    check(recovery);
    const store = await recovery.open(
      {
        scope: stored.scope,
        pair: stored.pair,
        operation: stored.operation,
        base: stored.base,
        from: stored.from,
        root,
      },
      current,
    );
    allowed(current);
    await store.discard(stored);
    r.delivered = { ...r.delivered, state: "discarded", root, returned: r.leg.transferred };
    r.phase = "settled";
    this.#state.save(r);
    return r.delivered;
  }
  async capture(b: Binding, input: string, current: Guard) {
    check(this.#state.row(b)?.delivered.input === input);
    return this.resume(b, current);
  }
  async resume(b: Binding, current: Guard, choices?: Choices): Promise<Delivery> {
    allowed(current);
    await this.#stop(b);
    const r = this.#state.row(b);
    check(r);
    if (r.phase === "settled") {
      this.#state.clear(r);
      return r.delivered;
    }
    check(r.phase === "in-use" || r.phase === "return", "No verified execution");
    const start = performance.now(),
      c = this.#connect(r, current, false, choices);
    try {
      if (r.phase === "in-use") {
        if (r.leg && !r.leg.done) await this.#leg(r, c, r.leg.from);
        delete r.leg;
        r.phase = "return";
        c.save();
      }
      const root = await this.#leg(r, c, "right");
      const l = r.leg!;
      if (!root) {
        check(l.released && l.stored);
        return {
          ...r.delivered,
          state: "secured",
          root: l.stored.root,
          returned: l.transferred,
          returnMs: Math.round(performance.now() - start),
        };
      }
      if (!l.released) await exact(c, l.operation, "right", root, c.destination());
      allowed(current);
      if (!c.offline) check(unchanged(r.claim.source));
      const returnMs = Math.round(performance.now() - start);
      if (b.work.kind === "hosted") {
        const publishing = performance.now();
        r.delivered.published = await this.#hosted(r, current).publish(r, c.save);
        r.delivered.publicationMs = Math.round(performance.now() - publishing);
      }
      r.phase = "settled";
      r.delivered = {
        ...r.delivered,
        state: root === r.delivered.input && r.delivered.returned === 0 ? "unchanged" : "applied",
        root,
        returnMs,
      };
      c.save();
      return r.delivered;
    } catch (e) {
      if (e instanceof Advanced) return { ...r.delivered, state: "conflict", root: r.base ?? undefined };
      if (e instanceof Conflict)
        return { ...r.delivered, state: "conflict", conflicts: e.paths, variants: r.leg?.conflicts };
      throw e;
    }
  }
}

export async function openWorkspace(context: {
  home: string;
  db: DatabaseSync;
  options: unknown;
  settings: { computers: { kind: string; id?: string }[] };
}) {
  const o = context.options as {
    binary: string;
    trustedLocal?: boolean;
    assignedVerifier?: boolean;
    authority?: string;
  };
  check(
    typeof o?.binary === "string" && isAbsolute(o.binary) && o.trustedLocal === true,
    "Configure a trusted local verifier",
  );
  const binary = realpathSync(o.binary);
  let repositories: Repositories | undefined;
  if (o.authority) {
    check(isAbsolute(o.authority));
    const mod = await import(pathToFileURL(o.authority).href);
    repositories = await mod.repositories();
  }
  return new Direct({
    repositories,
    home: context.home,
    db: context.db,
    binary,
    assignedVerifier: o.assignedVerifier === true,
    local: context.settings.computers.flatMap((m) => (m.kind === "local" && m.id ? [m.id] : [])),
  });
}

export function machine(home: string, options: unknown) {
  const o = options as {
    binary: string;
    trustedLocal?: boolean;
    assignedVerifier?: boolean;
    authority?: string;
  };
  check(typeof o?.binary === "string" && isAbsolute(o.binary) && o.trustedLocal === true);
  return listener(home, realpathSync(o.binary));
}
export { temporaryReturns } from "./pending.ts";
