import { StringDecoder } from "node:string_decoder";
import { setTimeout as sleep } from "node:timers/promises";
import { running, type ExecutionReport } from "../service.ts";
import type { Call } from "./protocol.ts";
import type { Delivery, Inspect } from "../contract/machine.ts";

export function describeFiles(id: string, files: Delivery) {
  const lines = ["Files " + files.state];
  if (files.transferred !== undefined || files.returned !== undefined)
    lines[0] += ` · sent ${files.transferred ?? 0} B · returned ${files.returned ?? 0} B`;
  if (files.published)
    lines[0] += ` · published revision ${files.published.revision} (${files.published.revisionId})`;
  if (files.state === "conflict" && files.variants?.length) {
    for (const v of files.variants) {
      lines.push(
        `${JSON.stringify(v.path)}  ${v.id}`,
        `  local ${v.local ?? "deleted"}  remote ${v.remote ?? "deleted"}`,
      );
    }
    lines.push(`Choose each conflict with --local ID or --remote ID on compute resume ${id}.`);
  } else if (files.state === "conflict") {
    lines.push("The destination changed. The original copy is retained. Check the current revision.");
  } else if (files.state === "pending" || files.state === "secured") {
    lines.push(`To finish returning the files, run compute resume ${id}.`);
  } else if (files.state === "blocked") {
    lines.push("Check access and the original directory before resuming delivery.");
  }
  if (files.root && ["secured", "conflict"].includes(files.state))
    lines.push("Retained snapshot " + files.root);
  return lines.join("\n");
}

function describe(d: Inspect) {
  const p = d.price;
  const budget = p.metered
    ? p.monthlyLimitMicros
      ? "USD " + (p.monthlyLimitMicros / 1000000).toFixed(2) + " monthly limit plus storage and metering lag"
      : "metered USD, reserve " + p.runMicros + " μUSD per run, " + d.remainingMicros + " μUSD available"
    : "unmetered";
  return [
    d.id,
    d.capabilities.os + "/" + d.capabilities.arch,
    !d.available ? "offline" : d.busy ? "busy" : "available",
    d.wake === "never" ? "no wake" : "on demand",
    d.permissions.join(", "),
    budget,
  ].join("  ");
}
export function display(r: any, json: boolean) {
  if (json) console.log(JSON.stringify(r));
  else if (r.kind === "list") for (const d of r.computers) console.log(describe(d));
  else if (r.kind === "inspect") console.log(describe(r.computer));
  else if (r.kind === "commands") {
    for (const c of r.commands)
      console.log(
        [c.id, c.computer, c.state, c.files?.state ?? "", new Date(c.createdAt).toISOString()]
          .filter(Boolean)
          .join("  "),
      );
    if (r.before !== null) console.error("Continue with compute history --before " + r.before);
  } else if (r.kind === "execution") {
    const { id, computer, state, detail, exitCode } = r.info;
    console.log(
      [id, computer, state, exitCode == null ? "" : "exit " + exitCode, detail].filter(Boolean).join("  "),
    );
    if (r.files) console.log(describeFiles(id, r.files));
  } else console.log(JSON.stringify(r, null, 2));
}

const terminalSize = () => ({
  rows: Math.max(1, Math.min(process.stdout.rows || 24, 300)),
  columns: Math.max(1, Math.min(process.stdout.columns || 80, 500)),
});
function terminal(call: Call, id: string, epoch: number, abort: AbortController) {
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw Error("Interactive mode needs a terminal. Use --detach or --json.");
  let pending = Promise.resolve();
  const send = (o: object) => {
    pending = pending
      .then(async () => {
        if (!abort.signal.aborted) await call({ id, key: crypto.randomUUID(), epoch, ...o });
      })
      .catch(() => abort.abort(Error("Input unconfirmed. Check status before sending further input.")));
  };
  const resize = () => send({ kind: "resize", ...terminalSize() });
  const decoder = new StringDecoder("utf8");
  const input = (buf: Buffer) => {
    if (buf.includes(29)) {
      abort.abort();
      return;
    }
    for (let i = 0; i < buf.length; i += 1024) {
      const text = decoder.write(buf.subarray(i, i + 1024));
      if (text) send({ kind: "input", text });
    }
  };
  const raw = !!process.stdin.isRaw;
  process.stdin.setRawMode(true);
  process.stdin.on("data", input);
  process.stdout.on("resize", resize);
  const end = () => abort.abort();
  process.stdin.once("end", end);
  process.once("SIGTERM", end);
  process.once("SIGHUP", end);
  resize();
  return async () => {
    process.stdin.off("data", input);
    process.stdin.off("end", end);
    process.stdout.off("resize", resize);
    process.off("SIGTERM", end);
    process.off("SIGHUP", end);
    process.stdin.setRawMode(raw);
    process.stdin.pause();
    await pending;
  };
}

export async function follow(
  call: Call,
  id: string,
  opts: { cursor?: number; json: boolean; once?: boolean; interactive?: boolean },
) {
  const abort = new AbortController();
  let cursor = opts.cursor ?? 0;
  let restore: (() => Promise<void>) | undefined;
  let noticed = false;
  try {
    for (;;) {
      if (abort.signal.aborted) {
        if (abort.signal.reason?.name !== "AbortError") throw abort.signal.reason;
        return 0;
      }
      const r: ExecutionReport = await call({ kind: "output", id, cursor });
      if (opts.interactive && r.info.pty && r.info.state === "running")
        restore ??= terminal(call, id, r.info.epoch, abort);
      if (!opts.json) {
        if (r.gap && !noticed) {
          console.error("[Earlier command output unavailable]");
          noticed = true;
        }
        for (const part of r.output) {
          const sink = part.stream === "stderr" ? process.stderr : process.stdout;
          sink.write(Buffer.from(part.data, "base64"));
        }
      }
      if (!opts.once && !running.has(r.info.state) && r.output.length && r.next > cursor) {
        // An exit receipt can arrive before this viewer has drained the
        // bounded log. In particular, reconnecting can start several pages
        // behind. Keep paging with the same ID and monotonically newer cursor.
        if (!opts.json) {
          cursor = r.next;
          continue;
        }
        for (;;) {
          const page: ExecutionReport = await call({ kind: "output", id, cursor: r.next });
          r.gap ||= page.gap;
          if (!page.output.length || page.next <= r.next) break;
          r.output.push(...page.output);
          r.next = page.next;
        }
      }
      if (opts.once || !running.has(r.info.state)) {
        if (opts.json) display(r, true);
        if (opts.once) return 0;
        if (!opts.json) {
          if (r.info.detail) console.error(r.info.detail);
          if (r.files) console.error(describeFiles(id, r.files));
        }
        if (r.info.exitCode !== null && r.info.exitCode !== 0) return r.info.exitCode;
        if (r.files && !["unchanged", "applied"].includes(r.files.state)) return 75;
        return r.info.state === "succeeded" || r.info.exitCode === 0 ? 0 : 1;
      }
      // For JSON callers request a final bounded log page including prior
      // output. A moving viewer advances by byte cursor.
      if (!opts.json) cursor = r.next;
      await sleep(opts.interactive ? 45 : 110);
    }
  } finally {
    await restore?.();
  }
}
