import type { ProcessAction, ProcessResult } from "../../protocol/thread/v2.ts";
import { digest } from "../compute/proposal.ts";
import { extend, requestStop, status, type Context } from "./runner.ts";
import type { Job } from "./store.ts";
import { inaccessible } from "./contract.ts";

type Control = Exclude<ProcessAction, { kind: "plan" | "start" | "list" | "resources" }>;
export type Access = {
  allowed(caller: string, job: Job): boolean;
  accept(threadId: string, job: Job): boolean;
};
export const person = "person";
const stale = "Input control changed. Check the command status again.";

export function list(ctx: Context & Access, caller: string, before?: number | null): ProcessResult {
  const processes = [];
  let last = null;
  for (const { job, seq } of ctx.store.list(before ?? undefined)) {
    if (!ctx.allowed(caller, job)) continue;
    if (processes.length === 50) return { kind: "list", processes, before: last };
    processes.push(status(job.info, ctx.now()));
    last = seq;
  }
  return { kind: "list", processes, before: null };
}

export async function control(
  ctx: Context & Access,
  caller: string,
  action: Control,
): Promise<ProcessResult> {
  const { pool, store } = ctx;
  const job = store.read(action.id);
  if (!ctx.allowed(caller, job)) throw Error(inaccessible);
  const { info } = job;
  const current = (): ProcessResult => ({ kind: "status", process: status(info, ctx.now()) });
  if (action.kind === "inspect") return current();
  const route = pool.process(job.caller, job.op);
  const handle = route?.provider.reservation(route.key)?.handle;
  if (action.kind === "logs") {
    const cursor = action.cursor ?? 0;
    if (!route || !handle) {
      // A missing route must not hide a lost outcome from an attached
      // viewer. Keep the cursor and never imply that absent bytes arrived.
      if (cursor && !info.startedAt) throw Error(inaccessible);
      return {
        kind: "logs",
        process: status(info, ctx.now()),
        output: [],
        next: cursor,
        screen: null,
        gap: info.startedAt !== null,
      };
    }
    const { provider } = route;
    const image =
      action.screen &&
      info.mode === "terminal" &&
      info.state === "running" &&
      "snapshot" in provider &&
      typeof provider.snapshot === "function"
        ? await provider.snapshot(handle).catch(() => null)
        : null;
    const page = provider.logs(handle, cursor);
    const screen =
      image &&
      image.cursor >= cursor &&
      image.cursor <= page.end &&
      Buffer.byteLength(image.content) <= 128 * 1024
        ? image
        : null;
    if (!ctx.allowed(caller, job)) throw Error(inaccessible);
    return {
      kind: "logs",
      process: status(info, ctx.now()),
      gap: page.gap,
      output:
        screen === null
          ? page.output.map(({ stream, bytes }) => ({ stream, data: Buffer.from(bytes).toString("base64") }))
          : [],
      next: screen?.cursor ?? page.next,
      screen: screen?.content ?? null,
    };
  }

  const hash = digest(action);
  const { key } = action;
  if (store.duplicate(caller, key, hash)) return current();
  const owner = caller === person;
  if (action.kind === "stop" && job.receipt?.state === "cancelled" && (owner || job.caller === caller)) {
    // A stop may have cancelled a queued launch before it got this lock.
    store.control(caller, key, hash, true);
    return current();
  }
  if (job.receipt || (job.stop && action.kind !== "stop")) throw Error("Command already stopped");
  if (caller !== job.caller && !owner && !["input", "resize"].includes(action.kind))
    throw Error(inaccessible);
  if ("epoch" in action) {
    if (action.epoch !== info.epoch) throw Error(stale);
    if (
      info.mode === "command" ||
      info.input === false ||
      info.state !== "running" ||
      !route ||
      !handle ||
      !route.provider.reservation(route.key)?.confirmed
    )
      throw Error("Command input unavailable");
    if (!owner && info.controller !== caller) throw Error(stale);
    if (action.kind === "resize") {
      if (
        info.mode !== "terminal" ||
        (owner && info.controller !== null) ||
        action.columns < 1 ||
        action.rows < 1 ||
        action.columns > 500 ||
        action.rows > 300
      )
        throw Error("Resize requires Terminal input control and a valid size");
    }
  }

  const delivery = action.kind === "input" || action.kind === "resize";
  store.atomic(() => {
    switch (action.kind) {
      case "input":
        if (owner && info.controller !== null) {
          info.controller = null;
          info.epoch++;
        }
        break;
      case "resize":
        break;
      case "handoff":
        if (!owner || (action.threadId && !ctx.accept(action.threadId, job))) throw Error(inaccessible);
        info.controller = action.threadId ?? null;
        info.epoch++;
        break;
      case "stop":
        requestStop(job, "Stop requested");
        break;
      case "background":
        if (info.mode !== "command" || !["running", "queued", "starting"].includes(info.state))
          throw Error("Only a fresh command can move to the background");
        info.mode = "background";
        break;
      case "extend":
        if (
          info.hourMicros == null ||
          info.state !== "running" ||
          !info.deadline ||
          ctx.now() >= info.deadline
        )
          throw Error("No extension available");
        if (action.hours == null && action.keepAlive == null) throw Error("Choose an extension");
        if (action.hours != null) extend(ctx, job, action.hours);
        if (action.keepAlive != null) info.keepAlive = action.keepAlive;
        break;
    }
    store.save(job);
    store.control(caller, key, hash, !delivery);
  });
  if (delivery) {
    // Per-Process serialization covers the permission check, epoch change,
    // dispatch and acknowledgement. Nothing can slip in at an old epoch.
    try {
      if (action.kind === "input") await route!.provider.write(handle!, Buffer.from(action.text));
      else {
        await route!.provider.resize(handle!, { columns: action.columns, rows: action.rows });
        info.columns = action.columns;
        info.rows = action.rows;
      }
      store.atomic(() => {
        store.save(job);
        store.delivered(caller, key);
      });
    } catch {
      throw Error("Input delivery unknown. Inspect output before continuing.");
    }
  }
  return current();
}
