// One controller and private database for a person's Computers. Services
// share a queue and a spending limit across Threads and their Sessions.
import type { Database } from "./database.ts";
import type { Operation, Receipt, Service } from "../contract/service.ts";
import { commands } from "./commands.ts";
import { approved, describe, digest, propose, reachable, type Offer, type Policy } from "./proposal.ts";
import { Queue, type Refusal, type Ticket } from "./queue.ts";
import { amount } from "./selection.ts";
export type { Offer, Policy } from "./proposal.ts";

type Options = {
  db: Database;
  computers: readonly Offer[];
  budgetMicros?: number;
  maxWarmMs?: number;
  queueMs?: number;
  // The enclosing Durable Object drives sweep() from its alarm.
  externalClock?: boolean;
  now?: () => number;
};

const retry: Receipt = { state: "retry" };
const unknown: Receipt = { state: "unknown" };
const errors = {
  expired: "The approved Computer did not become available in time",
  denied: "Original placement or grant unavailable. A different target requires approval.",
  budget: "Compute budget unavailable",
  stale: "Working Tree changed. Approve the current revision before running.",
  failed: "Preparation interrupted before launch",
};
function refusal(reason: Refusal): Receipt {
  return reason === "cancelled" ? { state: "cancelled" } : { state: "failed", text: errors[reason] };
}

export class ComputerPool {
  readonly #computers = new Map<string, Offer>();
  readonly #queue: Queue;
  readonly database: Database;
  readonly #now: () => number;
  readonly #maxWarmMs: number;
  readonly #queueMs: number;
  readonly #external: boolean;
  readonly #working = new Map<string, Promise<void>>();
  readonly #releasing = new Map<string, Promise<void>>();
  #timer?: NodeJS.Timeout;
  #closed = false;

  constructor({
    db,
    computers,
    budgetMicros = 0,
    maxWarmMs = 0,
    queueMs = 300_000,
    externalClock = false,
    now = Date.now,
  }: Options) {
    if (
      !amount(budgetMicros) ||
      !amount(maxWarmMs) ||
      !amount(queueMs) ||
      queueMs === 0 ||
      !amount(now() + Math.max(maxWarmMs, queueMs))
    )
      throw Error("Invalid Computer limits");
    this.#now = now;
    this.#external = externalClock;
    this.#maxWarmMs = maxWarmMs;
    this.#queueMs = queueMs;
    for (const offer of computers) this.add(offer);
    this.database = db;
    this.#queue = new Queue(db, budgetMicros);
    this.#schedule();
  }

  // Registration is additive. Changing an existing binding in place would
  // redirect leases and operations that were approved against that ID.
  readonly #owners = new Set<string>();
  add(offer: Offer) {
    if (this.#closed) throw Error("Pool closed");
    const {
      placement: {
        computer: { id },
      },
      exclusive,
      source,
    } = offer.provider.inventory();
    if (!id || this.#computers.has(id)) throw Error("Duplicate or missing Computer");
    const claims = [source, ...exclusive];
    if (new Set(claims).size !== claims.length || claims.some((v) => this.#owners.has(v)))
      throw Error("Overlapping Computer ownership");
    for (const resource of claims) this.#owners.add(resource);
    this.#computers.set(id, offer);
  }

  // Only an already registered Computer can supply a second
  // checkout. Never substitute the current checkout for a historical receipt.
  #offer(id: string, tree?: string | null) {
    const offer = this.#computers.get(id);
    if (!tree || !offer?.checkout) return offer;
    const provider = offer.checkout.tree(tree);
    const { placement, exclusive } = provider.inventory();
    const original = offer.provider.inventory();
    if (
      placement.computer.id !== id ||
      digest(placement.computer) !== digest(original.placement.computer) ||
      digest(exclusive) !== digest(original.exclusive) ||
      placement.tree !== tree
    )
      throw Error("Wrong Computer checkout");
    return { ...offer, provider };
  }

  // Only query IDs already present in the caller's scoped inventory.
  // Inventory is a synchronous snapshot. It cannot provision a machine.
  capabilities(id: string) {
    const inventory = this.#computers.get(id)?.provider.inventory();
    if (!inventory) return null;
    const { os, arch, tools, hardware } = inventory.placement.computer.capabilities;
    return {
      os,
      arch,
      tools,
      ...(hardware ? { hardware } : {}),
      terminals: inventory.terminals,
      trust: inventory.placement.profile.trust,
    };
  }

  online(id: string) {
    const offer = this.#computers.get(id);
    return !!offer && offer.online();
  }
  get spentMicros() {
    return this.#queue.spent;
  }
  status(computer: string) {
    return this.#queue.status(computer);
  }

  #schedule() {
    if (this.#external) return;
    clearTimeout(this.#timer);
    if (this.#closed) return;
    const at = this.#queue.wake();
    if (at !== null)
      this.#timer = setTimeout(
        () => void this.sweep(),
        Math.min(2147483647, Math.max(0, at - this.#now())),
      ).unref();
  }

  nextSweep() {
    return this.#queue.wake();
  }

  // Only release verified, detached leases. Other leases, including ones
  // outside this queue, still protect their Computer inside the provider.
  async sweep(releaseIdle?: string) {
    if (this.#closed) throw Error("Computer pool closed");
    const now = this.#now();
    const tasks = this.#queue.expire(now, releaseIdle).map((item) => {
      const { id } = item;
      // A slow delete must neither block another Computer's deadline nor
      // start a concurrent retry. Keep the next attempt durable until success.
      this.#queue.retry(id, now + 1000);
      const pending = this.#releasing.get(id);
      if (pending) return pending;
      const task = this.#release(item).finally(() => this.#releasing.delete(id));
      this.#releasing.set(id, task);
      return task;
    });
    this.#schedule();
    await Promise.all(tasks);
  }

  async #release({ id, source, computer, lease }: Ticket) {
    const base = this.#computers.get(computer);
    const provider = base?.checkout ? base.checkout.source(source) : base?.provider;
    if (!provider || !lease || provider.inventory().source !== source) return;
    const proof = provider.reservation(id);
    if (proof?.lease.id !== lease || (proof.state !== "detached" && proof.state !== "released")) return;
    try {
      await provider.release(proof.lease);
    } catch {
      // A lost reply leaves the provider's deletion proof intact.
      return;
    }
    this.#queue.released(id);
  }

  async close() {
    this.#closed = true;
    clearTimeout(this.#timer);
    await Promise.all([...this.#working.values(), ...this.#releasing.values()]);
  }

  commandKey(caller: string, key: string) {
    return digest([this.#queue.id, caller, key]);
  }

  // Private route to a specific launch, even after publication. Never
  // redirect a control to another provider with the same logical name.
  process(caller: string, op: Operation) {
    const key = this.commandKey(caller, op.key);
    const ticket = this.#queue.find(key);
    if (!ticket || ticket.digest !== digest([op.name, op.args, op.target])) return;
    const offer = this.#offer(ticket.computer, op.target.tree);
    if (!offer || offer.provider.inventory().source !== ticket.source) return;
    return { key, ticket, provider: offer.provider };
  }

  extend(caller: string, op: Operation, hours: number) {
    const route = this.process(caller, op);
    const { hourMicros, maxCostMicros } = op.target.decision ?? {};
    return (
      !!route &&
      hourMicros !== undefined &&
      maxCostMicros !== undefined &&
      hours > 0 &&
      amount(hours) &&
      amount(hourMicros * hours) &&
      this.#queue.charge(route.key, hourMicros * hours, maxCostMicros)
    );
  }

  service(caller: string, policy: Policy, processes = false): Service {
    if (!caller) throw Error("Missing caller");
    const scope = {
      pool: this.#queue.id,
      caller,
      policy,
      maxWarmMs: this.#maxWarmMs,
      queueMs: this.#queueMs,
      processes,
    };
    const busy = (id: string) => {
      const { running, queued, releasing } = this.status(id);
      return !!((!processes && running) || queued || releasing);
    };
    const current = (op: Operation, offer?: Offer) =>
      !!offer && !this.#closed && this.#queue.owns(offer.provider.inventory()) && approved(scope, offer, op);
    const selected = (op: Operation) => this.#offer(op.target.placement?.computer ?? "", op.target.tree);
    const apply =
      (phase: "start" | "reconcile" | "publish") =>
      async (op: Operation, signal?: AbortSignal): Promise<Receipt> => {
        if (
          this.#closed ||
          !op.key ||
          op.service !== "compute" ||
          (op.name !== "weave_shell" && !(processes && op.name === "weave_terminal"))
        )
          return unknown;
        const id = this.commandKey(caller, op.key);
        if (this.#working.has(id)) return retry;
        const finished = Promise.withResolvers<void>();
        this.#working.set(id, finished.promise);
        try {
          const offer = selected(op);
          const fingerprint = digest([op.name, op.args, op.target]);
          let item = this.#queue.find(id);
          if (!item) {
            // The caller persists the start intent first. Absence of a
            // ticket on recovery is never permission to execute.
            if (phase !== "start") return unknown;
            if (!offer || !current(op, offer)) return refusal("denied");
            const { placement, source } = offer.provider.inventory();
            item = this.#queue.enqueue(
              id,
              fingerprint,
              placement.computer.id,
              source,
              this.#now() + this.#queueMs,
              offer.lane?.(id, placement.tree),
            );
            this.#schedule();
          }
          if (item.digest !== fingerprint) return unknown;
          if (!offer || item.source !== offer.provider.inventory().source) {
            return item.state === "queued" ? this.#stop(id, "denied") : unknown;
          }
          const allowed = () => current(op, offer);
          const receipt = await this.#drive(
            item,
            offer,
            { ...op, key: id },
            allowed,
            phase === "publish",
            signal,
          );
          if (op.target.decision?.shared && offer.provider.reservation(id)?.confirmed) this.#queue.share(id);
          return receipt;
        } finally {
          this.#working.delete(id);
          finished.resolve();
        }
      };
    return {
      caller,
      resolve: (request) => {
        if (this.#closed) return null;
        try {
          return propose(
            scope,
            request,
            (request.computer
              ? [this.#offer(request.computer, request.tree)]
              : [...this.#computers.keys()].map((id) => this.#offer(id, request.tree))
            ).filter((offer): offer is Offer => !!offer && this.#queue.owns(offer.provider.inventory())),
            busy,
            this.#queue.remaining,
          );
        } catch {
          return null;
        }
      },
      describe: (op) => describe(selected(op)!, op),
      authorized: (op) => current(op, selected(op)),
      start: apply("start"),
      reconcile: apply("reconcile"),
      publish: apply("publish"),
    };
  }

  #stop(id: string, reason: Refusal) {
    this.#queue.settle(id, reason);
    return refusal(reason);
  }

  async #drive(
    item: Ticket,
    offer: Offer,
    op: Operation,
    allowed: () => boolean,
    publish: boolean,
    signal?: AbortSignal,
  ): Promise<Receipt> {
    const { id, computer, state } = item;
    const { provider } = offer;
    const { costMicros, warmMs } = op.target.decision!;
    const current = () => !signal?.aborted && allowed() && this.#queue.owns(provider.inventory(), true);
    const bridge = commands(provider, {
      current,
      retain: (lease) => {
        if (state === "retained" || state === "releasing") return true;
        if (!warmMs || !allowed() || provider.reservation(id)?.state === "released") return false;
        const retained = this.#queue.retain(id, lease, this.#now() + warmMs);
        this.#schedule();
        return retained;
      },
    });
    const launch = async () => {
      try {
        const receipt = await bridge.start(op);
        if (receipt.state === "failed") {
          if (signal?.aborted) return this.#stop(id, "cancelled");
          this.#queue.settle(id, "failed");
        }
        return receipt;
      } catch {
        // Lost preparation, cleanup or launch reply. Only the existing
        // provider receipt can authorize recovery from here.
        return retry;
      }
    };
    if (state === "queued") {
      if (publish) return unknown;
      const check = (): Receipt | undefined => {
        if (signal?.aborted) return this.#stop(id, "cancelled");
        if (this.#closed) return retry;
        if (!allowed()) return this.#stop(id, "denied");
        if (this.#now() >= item.deadline) return this.#stop(id, "expired");
        if (costMicros > this.#queue.remaining) return this.#stop(id, "budget");
        const { busy, shareable, unavailable, independent } = provider.inventory();
        if (
          (busy && !independent && !(op.target.decision?.shared && shareable)) ||
          unavailable ||
          !reachable(offer) ||
          this.status(computer).releasing ||
          this.#queue.first(computer, id) !== id
        )
          return retry;
      };
      const waiting = check();
      if (waiting) return waiting;
      const revision = await provider.revision().catch(() => undefined);
      const changed = check();
      if (changed) return changed;
      if (revision === undefined || revision < op.target.revision!) return retry;
      if (revision !== op.target.revision) return this.#stop(id, "stale");
      if (!this.#queue.claim(item, costMicros, this.#now())) return retry;
      return launch();
    }

    if (
      state !== "running" &&
      state !== "shared" &&
      state !== "retained" &&
      state !== "releasing" &&
      state !== "done"
    )
      return refusal(state);
    const proof = provider.reservation(id);
    if (!proof) return unknown;
    if (!proof.started) {
      if (state !== "running" || publish) return unknown;
      // Only an explicit checkpoint on this exact lease can resume an
      // installation. The queue already charged it. Acquire must return the
      // same lease and the provider rechecks the approved revision.
      if (proof.state === "installing" && current() && reachable(offer)) return launch();
      // A crash during preparation or dispatch grants no such permission.
      try {
        await provider.detach(proof.lease);
        await provider.release(proof.lease);
      } catch {
        return retry;
      }
      return this.#stop(id, signal?.aborted ? "cancelled" : "failed");
    }
    if (!publish) return bridge.reconcile(op);
    const receipt = await bridge.publish(op);
    if (receipt.revision !== undefined && (state === "running" || state === "shared"))
      this.#queue.settle(id, "done");
    return receipt;
  }
}
