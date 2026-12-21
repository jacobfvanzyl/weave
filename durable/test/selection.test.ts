import assert from "node:assert/strict";
import { test } from "node:test";
import type { Requirements } from "../../compute/contract/policy.ts";
import { choose, quote, type Candidate } from "../../compute/engine/selection.ts";
import { validate } from "../../compute/engine/placement.ts";

const needs: Requirements = {
  tree: "tree",
  environment: { id: "base", version: "1" },
  profile: { id: "work", trust: "personal", requires: { os: "linux", tools: ["bash"] } },
  requires: { arch: "aarch64", hardware: ["bridge"], tools: ["cargo"] },
  maxCostMicros: 20,
};
function offer(id: string, availability: Candidate["availability"], runMicros: number): Candidate {
  return {
    placement: {
      tree: needs.tree,
      environment: needs.environment,
      profile: needs.profile,
      computer: {
        id,
        lifetime: "managed",
        capabilities: { os: "linux", arch: "aarch64", hardware: ["bridge"], tools: ["cargo", "bash"] },
      },
    },
    availability,
    price: { runMicros, warmMinuteMicros: 3 },
  };
}

test("prefer reuse, then a queue, then provisioning, with a stable cost and ID tie-break", () => {
  const ready = offer("online", "ready", 10),
    busy = offer("busy", "busy", 5),
    offline = offer("lost", "offline", 0),
    cold = offer("new", "cold", 1),
    other = offer("another", "ready", 10);
  const select = (...offers: Candidate[]) => choose(needs, offers, 20, 0)?.candidate;
  assert.equal(select(offline, cold, busy, ready), ready);
  assert.equal(select(cold, busy), busy);
  assert.equal(select(offline, cold), cold);
  assert.equal(select(ready, other), other);
  assert.equal(select(other, ready), other);
  assert.equal(select(ready, offer("cheap", "ready", 2))?.placement.computer.id, "cheap");
  assert.equal(choose({ ...needs, override: "lost" }, [ready, offline], 20, 0)?.candidate, offline);
  assert.equal(choose({ ...needs, computers: ["new"] }, [ready, cold], 20, 0)?.candidate, cold);
  assert.equal(choose({ ...needs, override: "missing" }, [ready], 20, 0), undefined);
});

test("an explicit selection cannot relax trust, placement, tools, architecture or hardware", () => {
  const a = offer("named", "ready", 0);
  for (const delta of [
    { tree: "other" },
    { environment: { id: "base", version: "2" } },
    { access: "other" },
    { profile: { ...needs.profile, trust: "work" } },
    { profile: { ...needs.profile, maxCpus: 1 } },
    { requires: { os: "macos" } },
    { requires: { arch: "x86_64" } },
    { requires: { tools: ["clang"] } },
    { requires: { hardware: ["gpu"] } },
    { computers: [] },
  ])
    assert.equal(choose({ ...needs, ...delta, override: "named" }, [a], 20, 0), undefined);
  const profile = { ...needs.profile, requires: { hardware: ["other"] } };
  const placement = { ...a.placement, profile };
  assert.equal(choose({ ...needs, profile }, [{ ...a, placement }], 0, 0), undefined);
  assert.throws(
    () =>
      validate(
        {
          ...placement,
          computer: "named",
          key: "1",
          revision: 2,
          directory: "",
          program: { mode: "command", command: "true" },
        },
        placement,
      ),
    /Missing capability/,
  );
});

test("paid work is opt-in with whole-minute retention and bounded, exact arithmetic", () => {
  const a = offer("paid", "cold", 10);
  assert.equal(choose({ ...needs, maxCostMicros: undefined }, [a], 100, 0), undefined);
  assert.equal(choose(needs, [a], 9, 0), undefined);
  assert.equal(choose({ ...needs, warmMs: 1 }, [a], 20, 0), undefined);
  assert.equal(choose({ ...needs, warmMs: 60001 }, [a], 20, 61000)?.costMicros, 16);
  assert.equal(choose({ ...needs, warmMs: 60000 }, [a], 12, 61000), undefined);
  assert.equal(choose({ ...needs, warmMs: 60000, maxCostMicros: 12 }, [a], 20, 61000), undefined);
  for (const n of [NaN, Infinity, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(quote({ ...a.price, runMicros: n }, 1), undefined);
    assert.equal(quote({ ...a.price, warmMinuteMicros: n }, 0), undefined);
    assert.equal(quote(a.price, n), undefined);
  }
  assert.equal(quote({ ...a.price, warmMinuteMicros: Number.MAX_SAFE_INTEGER }, 1), undefined);
});
