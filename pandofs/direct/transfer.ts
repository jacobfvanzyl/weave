// One durable operation per direction. The stream has no hosted-tree semantics.
// Store every decision before crossing the boundary that it authorizes.
import type {
  AppliedReceipt,
  Refusal,
  AttachmentResult,
  Endpoint,
  Side,
  StoredReceipt,
  PendingIntent,
  TransferProposal,
} from "@pandofs/contracts/attachment";
import type { PendingStore } from "@pandofs/contracts/pending";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual as equal } from "node:util";
import { allowed, check, guarded, id, InterruptedOffer, type Guard, type Peer } from "./helper.ts";
import { policy, safe } from "./selection.ts";

export type Plan = {
  root: string;
  changed: string[];
  deletes: string[];
  proposal?: TransferProposal;
  bases: string[];
};
export type Choices = Record<string, "local" | "remote">;
export type Leg = {
  operation: string;
  base: string | null;
  from: Side;
  plan?: Plan;
  sending?: boolean;
  retiring?: string;
  temporary?: boolean;
  stored?: StoredReceipt;
  released?: boolean;
  applied?: AppliedReceipt;
  conflicts?: { id: string; path: string; local: string | null; remote: string | null }[];
  transferred: number;
  done?: boolean;
};
export type Pins = Pick<Endpoint, "scope" | "pair">;
export type Target = {
  peer: Peer;
  paths?: string[];
  localPaths?: string[];
  live?: boolean;
};
export type Recovery = {
  // Storage and its independent retention guarantee belong to the authenticated host.
  // The ordinary online path never calls this interface.
  open: (
    intent: PendingIntent,
    current: Guard,
  ) => Promise<Pick<PendingStore, "proof" | "put" | "read" | "describe" | "acknowledge" | "discard">>;
  retains: (intent: PendingIntent) => Promise<boolean>;
};
export type Connection = Pins & {
  source: () => Target;
  destination: () => Target;
  authorize: (paths: string[], removed: string[], bases: string[]) => void;
  current: Guard;
  save: () => void;
  offline?: boolean;
  freshReceipt?: boolean;
  recovery?: Recovery;
  choices?: Choices;
};
export class Conflict extends Error {
  constructor(readonly paths: string[]) {
    super("Resolve conflicting saves before returning files");
  }
}
export function endpoint(p: Pins, operation: string, side: Side, base: string | null, t: Target): Endpoint {
  return {
    version: 1,
    scope: p.scope,
    pair: p.pair,
    operation,
    base,
    side,
    filter: policy,
    ...(t.localPaths ? { localPaths: t.localPaths } : {}),
    ...(t.live ? { writer: "live" } : { quiescent: true }),
  };
}

export async function exact(p: Pins, operation: string, side: Side, root: string, t: Target) {
  const v = await t.peer.run({
    ...endpoint(p, operation, side, root, t),
    kind: "verify",
    expectedRoot: root,
  });
  check(v.state === "applied" && v.root === root, "Checkout changed");
}
function approve(c: Connection, plan: Plan) {
  allowed(c.current);
  check(
    id(plan.root) && [...plan.changed, ...plan.deletes, ...plan.bases].every(safe),
    "Unapproved transfer",
  );
  c.authorize(plan.changed, plan.deletes, plan.bases);
  allowed(c.current);
}
function matches(c: Connection, l: Leg, r: AppliedReceipt | StoredReceipt | Refusal) {
  return (
    r.version === 1 &&
    r.scope === c.scope &&
    r.pair === c.pair &&
    r.from === l.from &&
    r.operation === l.operation &&
    r.base === l.base &&
    r.root === l.plan?.root &&
    id(r.digest) &&
    (!l.plan?.proposal || r.digest === l.plan.proposal.digest)
  );
}

function accepted(c: Connection, l: Leg, r: AttachmentResult) {
  if (r.state === "conflict") {
    const entries = r.conflicts ?? [];
    check(entries.length);
    l.conflicts = entries.map(({ id, path, local, remote }) => ({
      id,
      path,
      local: (l.from === "right" ? local : remote)?.id ?? null,
      remote: (l.from === "right" ? remote : local)?.id ?? null,
    }));
    c.save();
    throw new Conflict(entries.map((x) => x.path));
  }
  check(r.receipt?.kind === "applied" && matches(c, l, r.receipt), "Receipt missing");
  check(r.state === "applied" || r.state === "merged", "Unfinished application");
  l.applied = r.receipt;
  delete l.conflicts;
  c.save();
}
async function recover(c: Connection, l: Leg, r: Target) {
  const side = l.from === "left" ? "right" : "left";
  const cmd = { ...endpoint(c, l.operation, side, l.base, r), expectedRoot: l.plan!.root };
  const status = await r.peer.run({ ...cmd, kind: "status" });
  if (status.receipt) return accepted(c, l, status);
  if (status.state === "pending") {
    const v = await r.peer.run({ ...cmd, kind: "recover" });
    if (v.receipt) return accepted(c, l, v);
    check(v.state !== "blocked" && v.state !== "pending", "Application still in progress");
  }
}
// If a live writer saved again during a failed send, get a durable
// refusal for that exact intent before retiring the old stream. A timeout,
// missing receipt, conflict or lost peer never amounts to refusal.
export class Replan extends Error {}
async function reconcileSend(c: Connection, l: Leg, s: Target, r: Target) {
  const p = l.plan!;
  const sender = endpoint(c, l.operation, l.from, l.base, s);
  const receiver = endpoint(c, l.operation, l.from === "left" ? "right" : "left", l.base, r);
  if (!l.retiring) {
    await recover(c, l, r);
    if (l.applied || l.conflicts) return;
    const scan = await s.peer.run({ ...sender, kind: "plan", paths: s.paths });
    if (scan.state === "ready") {
      if (scan.root !== p.root) throw new Replan();
      return;
    }
    const old = scan.pending;
    check(
      scan.state === "pending" &&
        old &&
        old.from === l.from &&
        old.scope === c.scope &&
        old.pair === c.pair &&
        old.operation === l.operation &&
        old.base === l.base &&
        old.root === p.root &&
        id(scan.pendingDigest),
    );
    if (p.proposal) check(p.proposal.digest === scan.pendingDigest);
    l.retiring = scan.pendingDigest;
    c.save();
  }
  allowed(c.current);
  const result = await r.peer.run({ ...receiver, kind: "refuse", expectedRoot: p.root, digest: l.retiring });
  check(
    result.state === "refused" &&
      result.refusal &&
      result.refusal.digest === l.retiring &&
      matches(c, l, result.refusal),
  );
  allowed(c.current);
  const retired = await s.peer.run({
    ...sender,
    kind: "cancel",
    expectedRoot: p.root,
    receipt: result.refusal,
  });
  check(retired.state === "cancelled" && equal(retired.refusal, result.refusal));
  throw new Replan();
}

async function secure(c: Connection, l: Leg, send: () => Target) {
  const p = l.plan!;
  check(c.recovery && l.from === "right" && l.base);
  const i: PendingIntent = {
    scope: c.scope,
    pair: c.pair,
    operation: l.operation,
    from: "right",
    base: l.base,
    root: p.root,
  };
  const store = await c.recovery.open(i, c.current);
  if (!l.stored) {
    check(await c.recovery.retains(i), "No independent base");
    allowed(c.current);
    const old = await store.proof(i);
    if (!old) {
      const s = send();
      const out = s.peer.send({
        ...endpoint(c, l.operation, "right", l.base, s),
        kind: "send",
        deletes: p.deletes,
        expectedRoot: p.root,
      });
      await store.put(
        i,
        guarded(out, c.current, (n) => (l.transferred += n)),
      );
    }
    const proof = old ?? (await store.proof(i));
    check(proof?.kind === "stored" && matches(c, l, proof), "No verified recovery copy");
    l.stored = proof;
    c.save();
  }
  if (!l.released) {
    check((await c.recovery.retains(i)) && equal(l.stored, await store.proof(i)));
    allowed(c.current);
    const s = send();
    check(!s.live);
    const release = await s.peer.run({
      ...endpoint(c, l.operation, "right", l.base, s),
      kind: "release",
      receipt: l.stored,
    });
    check(release.state === "released", "Preserve the last checkout");
    l.released = true;
    c.save();
  }
  if (c.offline) return;
  if (!l.applied) {
    check(equal(l.stored, await store.proof(i)));
    const { changed, deletes } = await store.describe(l.stored);
    check(equal(p.changed, changed) && equal(p.deletes, deletes));
    approve(c, p);
    const r = c.source();
    await recover(c, l, r);
    if (!l.applied) {
      accepted(
        c,
        l,
        await r.peer.run(
          {
            ...endpoint(c, l.operation, "left", l.base, r),
            kind: "receive",
            deletes,
            expectedRoot: i.root,
            choices: c.choices,
          },
          guarded(store.read(l.stored), c.current),
        ),
      );
    }
  }
  allowed(c.current);
  check(l.applied);
  // Re-entering here after a lost delete/ack is safe, including once proof()
  // stops returning a live object. The receipt is in the local transaction.
  await store.acknowledge(l.stored, l.applied);
  l.done = true;
}

async function plan(c: Connection, l: Leg, s: Target): Promise<Plan> {
  const v = await s.peer.run({
    ...endpoint(c, l.operation, l.from, l.base, s),
    paths: s.paths,
    kind: "plan",
    negotiate: true,
  });
  check(v.state === "ready" && id(v.root) && v.deletes && v.changed, "No approved transfer");
  const decision = {
    root: v.root,
    deletes: v.deletes,
    changed: v.changed,
    proposal: v.proposal,
    bases: v.suggestedBases ?? [],
  };
  approve(c, decision);
  return decision;
}

export async function transfer(c: Connection, l: Leg): Promise<string> {
  allowed(c.current);
  let choices: Choices | undefined;
  if (c.choices && l.conflicts) {
    const given = c.choices;
    check(
      l.conflicts.length === Object.keys(given).length &&
        l.conflicts.every((v) => ["remote", "local"].includes(given[v.id])),
    );
    choices =
      l.from === "right"
        ? given
        : Object.fromEntries(l.conflicts.map(({ id }) => [id, given[id] === "local" ? "remote" : "local"]));
  }
  const sending = l.from === "left" ? c.source : c.destination;
  const receiving = l.from === "left" ? c.destination : c.source;
  const side = l.from === "left" ? "right" : "left";
  if (!l.plan) {
    // plan() has just authorized this exact proposal. Saving is synchronous.
    // A restored proposal still needs a fresh check, as does every send
    // after negotiation below.
    l.plan = await plan(c, l, sending());
    c.save();
  } else if (!l.done) {
    approve(c, l.plan);
  }
  const p = l.plan;
  if (l.done) return p.root;
  if (l.base === p.root && !(l.from === "left" && c.freshReceipt)) {
    check(!p.changed.length && !p.deletes.length);
    const sender = sending();
    const verified = await sender.peer.run({
      ...endpoint(c, l.operation, l.from, p.root, sender),
      kind: "verify",
      expectedRoot: p.root,
    });
    if (verified.state === "stale") throw new Replan();
    check(verified.state === "applied" && verified.root === p.root);
    // A simultaneous local edit is *not* a reason to overwrite the caller.
    // The prelaunch path separately requires exact verification on both sides.
    l.done = true;
    return p.root;
  }
  if (l.from === "right" && c.offline && c.recovery && !l.applied) {
    l.temporary = true;
    c.save();
  }
  if (l.temporary) {
    await secure({ ...c, choices }, l, sending);
    return p.root;
  }
  const s = sending(),
    src = endpoint(c, l.operation, l.from, l.base, s);
  if (!l.applied) {
    const r = receiving();
    if (l.sending) await reconcileSend(c, l, s, r);
    if (!l.applied) {
      const dest = endpoint(c, l.operation, side, l.base, r);
      const pins = { expectedRoot: p.root, deletes: p.deletes };
      let negotiation = {};
      if (p.proposal) {
        const offer = { ...dest, ...pins, kind: "offer" as const, proposal: p.proposal, bases: p.bases };
        if (Buffer.byteLength(JSON.stringify(offer)) < 15 << 20) {
          let v: AttachmentResult;
          try {
            v = await r.peer.run(offer);
          } catch (error) {
            // A cold peer can disconnect during negotiation. Only a read-only
            // offer with no response is repeatable, before sending file bytes.
            if (!(error instanceof InterruptedOffer) || l.from !== "left" || l.sending) throw error;
            await delay(400);
            allowed(c.current);
            check(equal(p, await plan(c, l, sending())), "Checkout changed during negotiation");
            v = await r.peer.run(offer);
          }
          check(
            v.state === "offered" && v.root === p.root && v.offer?.digest === p.proposal.digest,
            "Refused transfer",
          );
          const proposed = { offer: v.offer, bases: p.bases };
          if (Buffer.byteLength(JSON.stringify({ ...src, paths: s.paths, ...pins, ...proposed })) < 15 << 20)
            negotiation = proposed;
        }
      }
      approve(c, p);
      l.sending = true;
      c.save();
      const out = s.peer.send({ ...src, ...pins, ...negotiation, paths: s.paths, kind: "send" });
      const applied = await r.peer.run(
        { ...dest, ...pins, ...negotiation, kind: "receive", choices },
        guarded(out, c.current, (n) => (l.transferred += n)),
      );
      accepted(c, l, applied);
    }
  }
  allowed(c.current);
  check(l.applied);
  const ack = await s.peer.run({ ...src, kind: "ack", receipt: l.applied });
  check(ack.state === "applied" || ack.state === "merged", "Missing acknowledgement");
  check(ack.receipt && matches(c, l, ack.receipt));
  l.done = true;
  return p.root;
}
