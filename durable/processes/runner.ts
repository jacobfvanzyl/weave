import type { ProcessInfo } from "../../protocol/thread/v2.ts";
import type { Receipt, Service } from "../../protocol/compute/service.ts";
import type { ComputerPool } from "../compute/pool.ts";
import type { Job, ProcessStore } from "./store.ts";
import { PublicationConflict } from "../../protocol/compute/index.ts";

const hour = 3_600_000;
const warn = 300_000;
export type Context = {
  store: ProcessStore;
  pool: ComputerPool;
  service(caller: string): Service;
  now(): number;
};
export function status(info: ProcessInfo, now: number): ProcessInfo {
  if (info.warningAt && info.warningAt <= now && info.state === "running" && !info.detail) {
    return {
      ...info,
      detail:
        info.hourMicros == null
          ? "Time limit approaching. This Process cannot be extended."
          : "Time limit approaching. Extend this Process to keep it running.",
    };
  }
  return info;
}

// All financial state and the intent to apply a new deadline commit together.
// Repeating the provider call sets the same absolute time, never an increment.
export function extend(ctx: Context, job: Job, hours: number) {
  const { info, caller, op } = job;
  const until = (info.deadline ?? 0) + hours * hour;
  const { pool, now } = ctx;
  const route = pool.process(caller, op);
  const max = route?.provider.inventory().runtime;
  if (
    job.renew ||
    job.stop ||
    info.state !== "running" ||
    !info.deadline ||
    !info.startedAt ||
    info.deadline <= now() ||
    hours < 1 ||
    hours > 720 ||
    !Number.isSafeInteger(until) ||
    until - now() > 30 * 24 * hour ||
    (max && until > info.startedAt + max) ||
    ctx.service(caller).authorized(op) !== true ||
    !pool.extend(caller, op, hours)
  )
    throw Error("Extension exceeds the approved budget, grant or runtime");
  info.costMicros += hours * info.hourMicros!;
  job.renew = until;
  info.detail = "Extension pending confirmation";
}

export function requestStop(job: Job, reason: string) {
  if (job.receipt || job.info.state === "publishing" || job.info.state === "conflict") return;
  job.stop = true;
  job.info.keepAlive = false;
  job.info.state = "stopping";
  job.info.detail = reason;
}
function deadline(info: ProcessInfo, until: number) {
  info.deadline = until;
  info.warningAt = Math.max(info.startedAt!, until - warn);
}
function finish(job: Job, receipt: Receipt) {
  const { info } = job;
  if (receipt.state === "retry" || receipt.state === "publish") return;
  job.receipt = receipt;
  info.state = receipt.state;
  info.keepAlive = false;
  info.published = receipt.revision ?? null;
  if (receipt.state === "unknown") info.detail = "Outcome unknown. Work retained. Do not repeat.";
  else if (info.startedAt == null) info.detail = receipt.text || "Stopped before launch";
  else info.detail = "";
}

async function drive(ctx: Context, job: Job, signal: AbortSignal) {
  const { store, pool, now } = ctx;
  const { caller, op, info } = job;
  const service = ctx.service(caller);
  const phase = job.dispatched ? "reconcile" : "start";
  if (!job.dispatched) {
    if (job.stop || signal.aborted) return finish(job, { state: "cancelled" });
    job.dispatched = true;
    info.state = "starting";
    store.save(job);
  }
  if (job.stop) signal = AbortSignal.abort();
  const receipt = (await service[phase]!(op, signal)) ?? { state: "unknown" };
  const route = pool.process(caller, op);
  if (route) info.costMicros = route.ticket.charge;
  if (route?.ticket.state === "queued") {
    info.state = "queued";
    return;
  }
  const proof = route?.provider.reservation(route.key);
  if (proof?.startedAt) {
    info.startedAt = proof.startedAt;
    if (op.target.decision?.limitMs && !info.deadline) deadline(info, proof.deadline!);
  }
  if (proof?.exit) {
    info.exitCode = proof.exit.kind === "exited" ? proof.exit.code : null;
    if (info.state !== "conflict") {
      info.state = "publishing";
      info.detail = "Waiting for final Working Tree publication";
    }
    info.keepAlive = false;
    store.save(job);
  }
  if (receipt.state === "publish") {
    const result = await service.publish!(op);
    if (!result || result.state === "retry") return;
    if (result.state === "unknown" && result.revision == null) {
      info.state = "conflict";
      info.detail = "Publication blocked. Working directory retained.";
      return;
    }
    return finish(job, result);
  }
  if (receipt.state !== "retry") return finish(job, receipt);
  if (!route || !proof?.confirmed || !proof.handle) return;
  const { provider } = route;
  if (!job.stop) info.state = "running";
  if (info.keepAlive && info.warningAt && now() >= info.warningAt && !job.renew) {
    try {
      store.atomic(() => {
        extend(ctx, job, 1);
        store.save(job);
      });
    } catch {
      info.keepAlive = false;
      info.detail = "Automatic extension unavailable. The current deadline still applies.";
    }
  }
  if (job.renew && !job.stop) {
    if (proof.deadline === job.renew || now() < info.deadline!) {
      if (proof.deadline !== job.renew) await provider.extend(proof.handle, job.renew);
      deadline(info, job.renew);
      delete job.renew;
      info.detail = "";
    } else {
      // A lost deadline acknowledgement is never permission to keep
      // spending. Stop at the last confirmed deadline, retaining its debit.
      delete job.renew;
      requestStop(job, "Extension unconfirmed at deadline");
    }
  }
  if (!job.stop && info.deadline && now() >= info.deadline) requestStop(job, "Time limit reached");
  if (job.stop || signal.aborted) {
    requestStop(job, info.detail || "Stop requested");
    store.save(job);
    await provider.cancel(proof.handle);
  } else {
    const published = await provider.synchronize(route.key);
    if (published !== undefined) {
      info.published = published;
      if (info.detail.startsWith("Live sync")) info.detail = "";
    }
  }
}

export async function monitor(ctx: Context, id: string, signal: AbortSignal) {
  const job = ctx.store.read(id);
  if (job.receipt) return;
  try {
    await drive(ctx, job, signal);
    if (job.info.detail.startsWith("Reconnecting")) job.info.detail = "";
  } catch (error) {
    // The durable intent and the provider's own deadline survive outages.
    // Recovery will reconcile, never send the launch again.
    if (error instanceof PublicationConflict) job.info.detail = "Live sync blocked. Local edits retained.";
    else if (!job.renew && !job.stop && job.info.state !== "publishing")
      job.info.detail = "Reconnecting to Computer. Last confirmed state shown.";
  }
  ctx.store.save(job);
}
