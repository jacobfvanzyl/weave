import { createHash } from "node:crypto";
import type { Availability, Decision, Price, Requirements } from "../contract/policy.ts";
import { canonical } from "../canonical.ts";
import type { Operation, Resolve, Target } from "../contract/service.ts";
import type { LeasedProvider } from "./leased.ts";
import { validate } from "./placement.ts";
import { amount, choose, quote } from "./selection.ts";
import { program } from "./commands.ts";

export type Offer = Readonly<{
  provider: LeasedProvider;
  price: Price & { monthlyLimitMicros?: number };
  // Cached control-plane observation. Must not probe or wake a Computer.
  online(): boolean;
  // Only adapters that independently stop each command may narrow FIFO
  // ownership. This is distinct from sharing a writable replica.
  lane?(key: string, tree: string): string;
  // A Computer registration may own multiple private checkout directories.
  // Each one has its own receipt database, but shares the same queue and price.
  checkout?: {
    tree(tree: string): LeasedProvider;
    source(source: string): LeasedProvider | undefined;
  };
}>;

export type Policy = {
  // A trusted grant version includes the policy and any operation-specific
  // restrictions. Consult the original grant to revalidate it, never the new home.
  resolve(request: Resolve): (Requirements & { grant: string; revision: number }) | null;
  current(op: Operation): boolean;
};

export function digest(value: unknown) {
  return createHash("sha256").update(canonical(value)).digest("hex");
}

export function reachable(offer: Offer) {
  try {
    return offer.online() === true;
  } catch {
    return false;
  }
}

function permitted(caller: string, { permission }: LeasedProvider) {
  return !permission || (permission.caller === caller && permission.active());
}

type Summary = Omit<Decision, "reference">;
type Scope = {
  pool: string;
  caller: string;
  policy: Policy;
  maxWarmMs: number;
  queueMs: number;
  processes: boolean;
};

// Fingerprint the *original* quote and all approved inputs. Availability can
// change while waiting. It must never cause a second selection.
function reference(
  pool: string,
  caller: string,
  offer: Offer,
  target: Target,
  { key, name, args }: Pick<Resolve, "key" | "name" | "args">,
  summary: Summary,
) {
  return digest([
    pool,
    caller,
    key,
    name,
    args,
    offer.provider.inventory().source,
    offer.price,
    target,
    summary,
  ]);
}

export function propose(
  { pool, caller, policy, maxWarmMs, queueMs, processes }: Scope,
  request: Resolve,
  offers: Iterable<Offer>,
  busy: (id: string) => boolean,
  remaining: number,
): Target | null {
  const { tree, home, compute, directory = "", minimumRevision = 0 } = request;
  const launch = program(request);
  if (!request.key || !tree || !compute || !launch || (!processes && launch.mode !== "command")) return null;
  const needs = policy.resolve(request);
  if (
    !needs ||
    needs.tree !== tree ||
    !needs.grant ||
    !amount(needs.revision) ||
    needs.revision < minimumRevision ||
    (request.environment && needs.environment.id !== request.environment) ||
    (request.environmentVersion && needs.environment.version !== request.environmentVersion) ||
    (request.computer && needs.override && needs.override !== request.computer)
  )
    return null;
  const candidates = [];
  for (const offer of offers) {
    if (!permitted(caller, offer.provider)) continue;
    const i = offer.provider.inventory();
    if (needs.client) {
      if (
        (i.sharedMachine && !needs.client.trustShared) ||
        (offer.price.metered && !needs.client.allowMetered)
      )
        continue;
    }
    if (
      (launch.mode !== "command" && offer.provider.permission) ||
      (launch.mode === "terminal" && !i.terminals)
    )
      continue;
    const availability: Availability =
      i.unavailable || !reachable(offer)
        ? "offline"
        : (i.busy && !i.independent && !(processes && i.shareable)) || busy(i.placement.computer.id)
          ? "busy"
          : i.resident
            ? "ready"
            : "cold";
    candidates.push({ placement: i.placement, availability, price: offer.price, offer });
  }
  const eligible = request.computer ? { ...needs, override: request.computer } : needs;
  const choice = choose(eligible, candidates, remaining, maxWarmMs);
  if (!choice) return null;
  const {
    candidate: { offer, availability, placement: installation },
    warmMs,
    costMicros,
  } = choice;
  const { placement } = offer.provider.binding();
  const { revision, grant } = needs;
  validate(
    {
      ...placement,
      tree,
      directory,
      revision,
      key: request.key,
      program: launch,
    },
    installation,
  );
  const target = {
    home,
    tree,
    directory,
    compute,
    environment: placement.environment.id,
    grant,
    revision,
    placement,
  };
  const inventory = offer.provider.inventory();
  const managed = installation.computer.lifetime === "managed";
  const hour = 3_600_000;
  const { hourMicros } = offer.price;
  const client = needs.client;
  const shared = processes && inventory.sharing && (!client || client.trustShared);
  const summary: Summary = {
    ...(client
      ? {
          client: {
            version: client.version,
            billing: offer.price.metered ? "metered" : offer.price.simulated ? "simulated" : "fixed",
            shared: inventory.sharedMachine || shared,
            ...(offer.price.monthlyLimitMicros ? { monthlyLimitMicros: offer.price.monthlyLimitMicros } : {}),
          },
        }
      : {}),
    availability,
    override: eligible.override !== undefined,
    costMicros,
    warmMs,
    queueMs,
    ...(shared ? { shared: true } : {}),
    ...(processes && (managed || client)
      ? {
          limitMs: Math.min(hour, inventory.runtime || hour, client ? client.maxSeconds * 1000 : hour),
          maxCostMicros: needs.maxCostMicros ?? 0,
          ...(!client &&
          hourMicros !== undefined &&
          amount(hourMicros) &&
          (!inventory.runtime || inventory.runtime > hour)
            ? { hourMicros }
            : {}),
        }
      : {}),
  };
  return {
    ...target,
    decision: { ...summary, reference: reference(pool, caller, offer, target, request, summary) },
  };
}

export function approved({ pool, caller, policy, maxWarmMs, queueMs }: Scope, offer: Offer, op: Operation) {
  try {
    const { decision, ...target } = op.target;
    if (
      !decision ||
      (decision.client &&
        decision.client.shared !== (offer.provider.inventory().sharedMachine || !!decision.shared)) ||
      op.service !== "compute" ||
      !program(op) ||
      quote(offer.price, decision.warmMs) !== decision.costMicros ||
      decision.warmMs > maxWarmMs ||
      decision.queueMs > queueMs
    )
      return false;
    const { reference: key, ...summary } = decision;
    return (
      key === reference(pool, caller, offer, target, op, summary) &&
      permitted(caller, offer.provider) &&
      policy.current(op) === true
    );
  } catch {
    return false;
  }
}

const reasons = {
  ready: "Reuse a ready Computer",
  busy: "Wait for the compatible busy Computer",
  cold: "Start a new Computer",
  offline: "Wait for this Computer to come online",
};

function duration(ms: number) {
  if (ms % 60000 === 0) return ms / 60000 + " min";
  if (ms % 1000 === 0) return ms / 1000 + " s";
  return ms + " ms";
}

export function describe(offer: Offer, op: Operation) {
  const { tree, revision, directory, decision } = op.target;
  const { computer, environment, profile } = offer.provider.inventory().placement;
  const { os, arch, tools, hardware = [] } = computer.capabilities;
  const { override, availability, costMicros, warmMs, queueMs } = decision!;
  const idle =
    computer.lifetime === "permanent"
      ? "Leave the permanent Computer in place"
      : warmMs
        ? "Keep warm for " + duration(warmMs)
        : "Release when idle";
  const price = (amount: number) => {
    const digits = String(amount).padStart(7, "0");
    return digits.slice(0, -6) + "." + digits.slice(-6);
  };
  const cost = offer.price.simulated
    ? "Reserve " + price(costMicros) + " in test credit (simulation only)"
    : offer.price.metered
      ? offer.price.monthlyLimitMicros
        ? "Shared USD " +
          (offer.price.monthlyLimitMicros / 1_000_000).toFixed(2) +
          " monthly limit · Stops when idle · Metering can lag and cold storage is extra"
        : "Reserve USD " + price(costMicros) + " for one run · Metering can lag and cold storage is extra"
      : costMicros
        ? "Maximum " + price(costMicros) + " in account currency"
        : "No charge";
  return [
    "Computer " + computer.id + (override ? " (explicit selection)" : ""),
    offer.price.monthlyLimitMicros && availability === "cold"
      ? "Wake the private Computer"
      : reasons[availability],
    [os, arch, ...tools, ...hardware].join(", "),
    "Profile " + profile.id + " (" + profile.trust + ")",
    computer.lifetime === "permanent"
      ? "Runs as the local OS account with access to its files and services." +
        (revision === 0 ? "" : " Changes to the Project publish on exit.")
      : undefined,
    revision === 0 && tree === "computer-only"
      ? "Computer only · No files sync to Weave"
      : tree + "/" + directory + " at revision " + revision,
    environment.id + "@" + environment.version,
    offer.provider.permission?.description,
    "Queue up to " + duration(queueMs),
    idle,
    cost,
    decision!.shared ? "Shared working directory" : undefined,
    decision!.limitMs
      ? "Stops after " +
        duration(decision!.limitMs) +
        (decision!.hourMicros == null ? "" : " unless extended")
      : undefined,
    offer.price.metered && !decision!.shared
      ? "One writable copy · File changes publish on exit · Concurrent edits can require recovery"
      : undefined,
    decision!.hourMicros != null
      ? "Additional hours " +
        price(decision!.hourMicros) +
        " each · Total limit " +
        price(decision!.maxCostMicros ?? 0) +
        " in account currency"
      : undefined,
    op.name === "weave_terminal"
      ? op.args.script
        ? "Terminal · " + JSON.stringify(op.args.script)
        : "Persistent interactive Terminal · " + (op.args.shell ?? "bash")
      : (op.args.background ? "Background · " : "") + JSON.stringify(op.args.command),
  ]
    .filter(Boolean)
    .join(" · ");
}
