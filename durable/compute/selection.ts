import { isDeepStrictEqual } from "node:util";
import type { Availability, Price, Requirements } from "../../protocol/compute/policy.ts";
import { supports, type Placement } from "./placement.ts";

export type Candidate = {
  placement: Placement;
  availability: Availability;
  price: Price;
};

export function amount(value: number) {
  return Number.isSafeInteger(value) && value >= 0;
}

// Charge whole minutes, rounding up once. Refuse an unknown or unrepresentable price.
export function quote(price: Price, warmMs: number) {
  if (!price || !amount(price.runMicros) || !amount(price.warmMinuteMicros) || !amount(warmMs)) return;
  const total = price.runMicros + Math.ceil(warmMs / 60000) * price.warmMinuteMicros;
  if (amount(total)) return total;
}

// Prefer queueing on a compatible busy installation to provisioning a
// second one. A usable alternative still wins over an offline Computer.
const rank = { ready: 0, busy: 1, cold: 2, offline: 3 };
export function choose<T extends Candidate>(
  needs: Requirements,
  candidates: readonly T[],
  remainingMicros: number,
  maxWarmMs: number,
) {
  const {
    tree,
    environment,
    profile,
    requires = {},
    override,
    computers,
    warmMs = 0,
    maxCostMicros = 0,
  } = needs;
  if (
    !tree ||
    !profile.trust ||
    !amount(remainingMicros) ||
    !amount(maxCostMicros) ||
    !amount(maxWarmMs) ||
    !amount(warmMs) ||
    warmMs > maxWarmMs
  )
    return;
  let best: { candidate: T; costMicros: number; warmMs: number } | undefined;
  for (const candidate of candidates) {
    const { placement: p, price, availability } = candidate;
    const { id, capabilities, lifetime } = p.computer;
    if (
      (override !== undefined && id !== override) ||
      (computers && !computers.includes(id)) ||
      p.tree !== tree ||
      p.access !== needs.access ||
      !isDeepStrictEqual(p.environment, environment) ||
      !isDeepStrictEqual(p.profile, profile) ||
      !supports(capabilities, profile.requires) ||
      !supports(capabilities, requires)
    )
      continue;
    const idle = lifetime === "managed" ? warmMs : 0;
    const cost = quote(price, idle);
    if (cost === undefined || cost > Math.min(remainingMicros, maxCostMicros)) continue;
    if (best) {
      const order = rank[availability] - rank[best.candidate.availability] || cost - best.costMicros;
      if (order > 0 || (order === 0 && id >= best.candidate.placement.computer.id)) continue;
    }
    best = { candidate, costMicros: cost, warmMs: idle };
  }
  return best;
}
