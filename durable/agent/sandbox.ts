// Only the initial, durably claimed call receives a revision check. On a
// restart Pi can inspect or stop that operation, never dispatch it again.
import type { Sandbox } from "../../compute/engine/sandbox.ts";
import { running, type ExecutionReport } from "../../compute/service.ts";
import type { Operation, Receipt } from "../native/types.ts";

export async function sandboxShell(
  box: Sandbox,
  op: Operation,
  save: (page: string) => void,
  signal?: AbortSignal,
  start?: () => Promise<boolean>,
): Promise<Receipt> {
  const key = op.key;
  if (start) {
    if (signal?.aborted) return { state: "cancelled", text: "Cancelled before launch" };
    await box.exec(key, { script: String(op.args.command) }, async () => (await start()) && !signal?.aborted);
  }
  const report = await box.lookup(key);
  if (report?.kind !== "execution") return { state: "unknown", text: "Missing Compute receipt" };
  let r: ExecutionReport = report;
  const id = r.info.id;
  let stopping = false;
  const until = Date.now() + 5000;
  while (running.has(r.info.state)) {
    if (!stopping && signal?.aborted) {
      await box.request({ kind: "stop", id, key: "stop-" + id });
      stopping = true;
    }
    // Let Pi park the turn while Compute continues to reconcile on its own.
    if (Date.now() >= until) return { state: "retry" };
    const next = await box.request({ kind: "wait", id, waitMs: 200 });
    if (next.kind !== "execution") return { state: "unknown" };
    r = next;
  }
  const state = r.info.state;
  const returned = r.files?.state === "applied" || r.files?.state === "unchanged";
  const summary =
    "Sandbox " +
    box.computer +
    " · generation " +
    (box.generation(id) ?? "unstarted") +
    " · " +
    id +
    " · " +
    state +
    (r.info.exitCode === null ? "" : " · exit " + r.info.exitCode) +
    " · files " +
    (r.files?.state ?? "unavailable");
  const output = Buffer.concat(r.output.map((o) => Buffer.from(o.data, "base64"))).toString();
  const pages = output.match(/[\s\S]{1,16384}/gu) ?? [];
  for (const page of pages) save(page);
  return {
    state:
      state === "failed" || state === "cancelled"
        ? state
        : state === "succeeded" && returned
          ? "succeeded"
          : "unknown",
    text:
      summary +
      "\n" +
      (pages[0] ?? "") +
      (r.gap ? "\n[partial output]" : "") +
      (!returned && r.info.startedAt !== null
        ? "\nInspect the retained return. Do not repeat the command."
        : ""),
  };
}
