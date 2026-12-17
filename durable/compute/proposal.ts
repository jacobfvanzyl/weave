import { createHash } from "node:crypto";
import type { Availability, Decision, Price, Requirements } from "../../protocol/compute/policy.ts";
import { canonical } from "../canonical.ts";
import type { Operation, Resolve, Target } from "../native/types.ts";
import type { LeasedProvider } from "./leased.ts";
import { validate } from "./placement.ts";
import { amount, choose, quote } from "./selection.ts";

export type Offer = Readonly<{
  provider: LeasedProvider;
  price: Price;
  // Cached control-plane observation. Must not probe or wake a Computer.
  online(): boolean;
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
type Scope = { pool: string; caller: string; policy: Policy; maxWarmMs: number; queueMs: number };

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
  { pool, caller, policy, maxWarmMs, queueMs }: Scope,
  request: Resolve,
  offers: Iterable<Offer>,
  busy: (id: string) => boolean,
  remaining: number,
): Target | null {
  const { name, args, tree, home, compute, directory = "", minimumRevision = 0 } = request;
  if (
    !request.key ||
    name !== "weave_shell" ||
    !tree ||
    !compute ||
    typeof args.command !== "string" ||
    !args.command
  )
    return null;
  const needs = policy.resolve(request);
  if (
    !needs ||
    needs.tree !== tree ||
    !needs.grant ||
    !amount(needs.revision) ||
    needs.revision < minimumRevision ||
    (request.environment && needs.environment.id !== request.environment)
  )
    return null;
  const candidates = [];
  for (const offer of offers) {
    if (!permitted(caller, offer.provider)) continue;
    const i = offer.provider.inventory();
    const availability: Availability =
      i.unavailable || !reachable(offer)
        ? "offline"
        : i.busy || busy(i.placement.computer.id)
          ? "busy"
          : i.resident
            ? "ready"
            : "cold";
    candidates.push({ placement: i.placement, availability, price: offer.price, offer });
  }
  const choice = choose(needs, candidates, remaining, maxWarmMs);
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
      program: { mode: "command", command: args.command },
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
  const summary = { availability, override: needs.override !== undefined, costMicros, warmMs, queueMs };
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
      op.service !== "compute" ||
      op.name !== "weave_shell" ||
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
  const digits = String(costMicros).padStart(7, "0");
  const cost = costMicros
    ? "Maximum " + digits.slice(0, -6) + "." + digits.slice(-6) + " in account currency"
    : "No charge";
  return [
    "Computer " + computer.id + (override ? " (explicit selection)" : ""),
    reasons[availability],
    [os, arch, ...tools, ...hardware].join(", "),
    "Profile " + profile.id + " (" + profile.trust + ")",
    tree + "/" + directory + " at revision " + revision,
    environment.id + "@" + environment.version,
    offer.provider.permission?.description,
    "Queue up to " + duration(queueMs),
    idle,
    cost,
    JSON.stringify(op.args.command),
  ]
    .filter(Boolean)
    .join(" · ");
}
