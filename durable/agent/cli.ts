#!/usr/bin/env node
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { Transcript, type Batch } from "../ag-ui/transcript.ts";
import { account, limits } from "./account.ts";
import { outputTokens } from "./settings.ts";
import { connect, type Client } from "./client.ts";

process.umask(0o077);
const home = resolve(process.env.WEAVE_AGENT_HOME || join(homedir(), ".local/state/weave-agent"));
const controls = `Enter text to submit or queue a follow-up. Use /steer TEXT during a turn.
/approve ID   /deny ID   /answer ID TEXT   /stop [TURN]   /usage   /detach
/model [MODEL_ID]   /effort [LEVEL]   Changes apply from the next turn.
/output [N]   Show the response limit or change it while idle.
Ctrl-D detaches. Ctrl-C stops the current turn or detaches when idle.`;
const help = `Usage  weave agent [new [PATH] | attach ID | list | status | login | check | logout | serve]

Start a private, durable Pi Thread in a standalone Git checkout.
New writable Threads use YOLO. Edits and shell run without confirmation.
Only use a trusted checkout free of secrets. Commands can access its entire
contents, including .git and ignored files. The model receives project context
and tool results via Weave's dedicated ChatGPT sign-in.

  --repo PATH      Initial project folder (defaults to the current directory)
  --effort LEVEL   low, medium (default), high, xhigh or max on gpt-6.3-astra
  --requests N     Per-turn request limit, 1–128 (default 24)
  --output N       Per-response output limit, 256–32768 tokens (default 32768)
  --review         Require approval for each edit, patch and shell command
  --read-only      Omit edits and shell for the lifetime of the Thread
  --prompt TEXT    Submit initial text on creation or attach
  --tui            Full-screen Thread with a local draft and Activity
  --detach         Print the Thread ID and leave the service running
  --json           Print machine-readable status or list

${controls}

In --tui, Enter steers active work. Tab switches to queue. Ctrl+O opens
Activity, Ctrl+R answers or reviews, Ctrl+C stops work and Ctrl+D detaches.
Use Alt+M or Alt+E to pick a model or effort while composing.`;
const safe = (text: string) =>
  text.replace(
    /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu,
    (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"),
  );
const log = (text: string) => console.log(safe(text));
const warn = (text: string) => console.error(safe(text));
function invalid(message: string): never {
  process.exitCode = 2;
  throw Error(message + " See weave agent --help.");
}

async function owner(action: string) {
  const access = account(join(home, "account"));
  try {
    if (action === "serve") {
      const { serve } = await import("./service.ts");
      const stop = await serve(home, access);
      const done = Promise.withResolvers<void>();
      process.on("SIGTERM", done.resolve);
      process.on("SIGINT", done.resolve);
      await done.promise;
      await stop();
    } else if (action === "logout") {
      const { revoked } = await access.logout();
      log(revoked === false ? "Signed out locally. Remote revocation is unconfirmed." : "Signed out.");
    } else {
      if (action === "login" && !access.status().configured) {
        const ok = await access.login((local) => {
          const { host, port } = new URL(local);
          warn("Open this private link on " + host + " to continue to auth.openai.com\n" + local);
          warn(
            "For a remote browser, first forward this port from your computer with\nssh -NT -L 127.0.0.1:" +
              port +
              ":127.0.0.1:" +
              port +
              " USER@SERVICE_HOST",
          );
        });
        if (!ok) throw Error("Sign-in expired or was declined");
      }
      const status = await access.check();
      log(JSON.stringify(status));
      if (!status.ready) process.exitCode = 1;
    }
  } finally {
    await access.close();
  }
}

function render(client: Client, transcript: Transcript) {
  let partial = "",
    decision: string | undefined;
  let review: Promise<void> | undefined;
  const more = (text: string) => {
    process.stdout.write(safe(text.startsWith(partial) ? text.slice(partial.length) : "\n" + text));
    partial = text;
  };
  function update({ changes, state }: Batch) {
    for (const { item } of changes) {
      switch (item.kind) {
        case "input":
          log("\nYou [" + item.turnId + "] " + item.text);
          break;
        case "steer":
          log("[steer] " + item.text);
          break;
        case "assistant":
          more(item.text);
          log("");
          partial = "";
          break;
        case "question":
          log("[question " + item.requestId + "] " + item.question);
          break;
        case "answer":
          log(
            "[decision " +
              item.requestId +
              "] " +
              (item.answer.kind === "text" ? item.answer.text : item.answer.allow ? "approved" : "denied"),
          );
          break;
        case "toolProposed":
          log("[tool " + item.callId + "] " + item.summary);
          break;
        case "toolStarted":
          log("[started " + item.callId + "]");
          break;
        case "toolEnded":
          log("[" + item.outcome + " " + item.callId + "]" + (item.edit ? " " + item.edit : ""));
          break;
        case "turnEnded":
          log(
            (partial ? "\n" : "") +
              "[" +
              item.outcome.kind +
              "]" +
              (item.outcome.kind === "failed" ? " " + item.outcome.message : ""),
          );
          partial = "";
          break;
      }
    }
    if (state.partial) more(state.partial);
    const request = transcript.pending;
    if (!request) {
      decision = undefined;
      return;
    }
    const { requestId: id, interrupt } = request;
    if (decision === id) return;
    decision = id;
    if (interrupt.reason === "input_required") log("/answer " + id + " TEXT");
    else
      review = client
        .review(id)
        .then((detail) => {
          if (detail && transcript.pending?.requestId === id) {
            log("\nOwner review " + id + "\n" + JSON.stringify(detail, null, 2));
            log("/approve " + id + "   /deny " + id);
          }
        })
        .catch(() => warn("Review unavailable. Reattach to check this decision."));
  }
  return { update, initialReview: () => review };
}

async function interactive(client: Client, view: Transcript) {
  const input = createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: !!process.stdin.isTTY,
  });
  const received = async (text: string) => {
    const [cmd = "", id = "", ...rest] = text.split(/\s+/);
    const active = view.state.active;
    if (!text.startsWith("/")) return client.submit(text);
    if (cmd === "/help") return log(controls);
    if (cmd === "/detach") return input.close();
    if (cmd === "/usage") return log(JSON.stringify(await client.usage()));
    if (cmd === "/output" && !rest.length) {
      if (!id) {
        const row = (await client.list()).find((item) => item.id === view.threadId);
        if (row) return log("Output limit · " + row.output + " tokens per response");
        return warn("Output limit unavailable.");
      }
      const tokens = Number(id);
      if (!/^\d+$/.test(id) || !outputTokens.safeParse(tokens).success) return warn("Use /output 256–32768.");
      if (active || view.state.queued.length) return warn("Change the output limit when the Thread is idle.");
      try {
        const { inference } = await client.usage();
        if (!inference) return warn("Output setting unavailable.");
        const saved = await client.chooseOutput(view.state.head.generation, inference.revision, tokens);
        return log("Output limit · " + saved.output + " tokens per response");
      } catch {
        return warn("Change unconfirmed. Check /output before trying again.");
      }
    }
    if ((cmd === "/model" || cmd === "/effort") && !rest.length) {
      try {
        const { current, next, models, generation, revision } = await client.modelOptions();
        const selected = next ?? current;
        if (!id) {
          log("Current · " + current.model + " · " + current.effort);
          if (next) log("Next turn · " + next.model + " · " + next.effort);
          for (const m of models)
            if (cmd === "/model" || m.model === selected.model) log(m.model + " · " + m.efforts.join(", "));
          return;
        }
        const model = cmd === "/model" ? id : selected.model;
        const level = cmd === "/effort" ? id : selected.effort;
        const effort = models.find((m) => m.model === model)?.efforts.find((e) => e === level);
        if (!effort) return warn("Unavailable combination. Use /model to see compatible efforts.");
        const saved = await client.chooseModel(generation, revision, { model, effort });
        return log((saved.next ? "Next turn" : "Current") + " · " + model + " · " + effort);
      } catch {
        return warn("Settings unconfirmed. Reconnect and use /model to check.");
      }
    }
    if (cmd === "/stop" && (id || active)) return client.command(id || active!, { kind: "cancel" });
    if (cmd === "/steer" && id && active)
      return client.command(active, {
        kind: "steer",
        prompt: [{ kind: "text", text: text.slice(7).trim() }],
      });
    const pending = view.pending;
    if (id && pending?.requestId === id) {
      if ((cmd === "/approve" || cmd === "/deny") && !rest.length && pending.interrupt.reason === "tool_call")
        return client.command(pending.turnId, {
          kind: "answer",
          requestId: id,
          answer: { kind: "decision", allow: cmd === "/approve" },
        });
      if (cmd === "/answer" && rest.length && pending.interrupt.reason === "input_required")
        return client.command(pending.turnId, {
          kind: "answer",
          requestId: id,
          answer: { kind: "text", text: rest.join(" ") },
        });
    }
    warn("No matching action. Check the current turn and decision ID. Use /help for commands.");
  };
  input.on("SIGINT", () => {
    const turn = view.state.active;
    if (turn)
      void client.command(turn, { kind: "cancel" }).catch(() => warn("Could not confirm cancellation."));
    else input.close();
  });
  let lost = false;
  void client.done.then(() => {
    lost = true;
    input.close();
  });
  try {
    for await (const raw of input) {
      const line = raw.trim();
      if (!line) continue;
      const receipt = await received(line);
      if (receipt?.kind === "rejected") warn("Rejected — " + receipt.reason);
      if (receipt?.kind === "accepted") log("[accepted " + receipt.key + "]");
      if (line === "/detach") break;
    }
  } finally {
    input.close();
    if (lost) process.exitCode = 3;
    warn((lost ? "Connection lost. " : "Detached. ") + "Resume with weave agent attach " + view.threadId);
  }
}

async function main() {
  const { values: v, positionals: args } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      repo: { type: "string" },
      effort: { type: "string" },
      requests: { type: "string" },
      output: { type: "string" },
      "read-only": { type: "boolean" },
      review: { type: "boolean" },
      prompt: { type: "string" },
      tui: { type: "boolean" },
      detach: { type: "boolean" },
      json: { type: "boolean" },
    },
  });
  if (v.help) return log(help);
  const [action = "new", arg, ...extra] = args;
  const create = action === "new",
    attach = action === "attach";
  const ownerCommand = ["serve", "login", "check", "logout"].includes(action);
  if (
    extra.length ||
    (attach && !arg) ||
    (!create && !attach && arg) ||
    (create && arg && v.repo) ||
    (v.review && v["read-only"]) ||
    (!create &&
      [v.repo, v.effort, v.requests, v.output, v["read-only"], v.review].some((x) => x !== undefined)) ||
    (!create && !attach && (v.prompt !== undefined || v.detach || v.tui)) ||
    (v.tui && v.detach) ||
    (v.json && !["status", "list"].includes(action)) ||
    (!ownerCommand && !create && !attach && action !== "list" && action !== "status")
  )
    invalid("Invalid command or options.");
  if (v.tui && (!process.stdin.isTTY || !process.stdout.isTTY))
    invalid("--tui needs an interactive terminal.");
  if (ownerCommand) return owner(action);
  const parsed = limits.safeParse({
    effort: v.effort,
    requests: v.requests === undefined ? undefined : Number(v.requests),
    output: v.output === undefined ? undefined : Number(v.output),
  });
  if (!parsed.success) invalid("Unsupported reasoning effort or budget.");
  const client = await connect(home).catch(() => {
    process.exitCode = 3;
    throw Error("Cannot reach the private service. Check systemctl --user status weave-agent.");
  });
  try {
    if (action === "list") {
      const rows = await client.list();
      if (v.json) return console.log(JSON.stringify(rows));
      for (const r of rows)
        log(
          [
            r.id,
            r.activity,
            ...(r.model ? [r.model] : []),
            r.effort,
            r.readOnly ? "read-only" : r.yolo ? "YOLO" : "review",
            JSON.stringify(r.path),
            r.title ?? "",
          ].join("\t"),
        );
      if (!rows.length) log("No Threads yet. Run weave agent in a Git checkout.");
      return;
    }
    const status = await client.status();
    if (action === "status") {
      if (v.json) return console.log(JSON.stringify(status));
      log(
        "Service running · " +
          status.threads +
          " Threads · " +
          status.model +
          " · " +
          (status.ready
            ? "ChatGPT ready"
            : status.configured
              ? "run weave agent check"
              : "run weave agent login"),
      );
      if (status.unhealthy.length) warn("Check Thread health " + status.unhealthy.join(", "));
      return;
    }
    if (create && !status.ready) throw Error("Sign in and verify the grant with weave agent login.");
    if (v.tui && !status.owner) throw Error("Update the Agent service before using the full-screen view.");
    const id = create
      ? await client.create(
          resolve(arg ?? v.repo ?? "."),
          { ...parsed.data, review: v.review },
          !!v["read-only"],
        )
      : arg!;
    const view = new Transcript(id);
    if (v.tui) {
      if (attach && !(await client.list()).some((t) => t.id === id)) throw Error("Unknown Thread");
      if (v.prompt !== undefined) {
        await client.attach(view);
        const receipt = await client.submit(v.prompt);
        if (receipt.kind === "rejected") throw Error("Rejected — " + receipt.reason);
      }
      client.close();
      const { runTui } = await import("./tui.ts");
      return await runTui(
        id,
        { owner: status.owner, open: (signal) => connect(home, status.owner, signal) },
        { directory: join(home, "viewer") },
      );
    }
    if (!v.detach) {
      const info = (await client.list()).find((t) => t.id === id);
      if (!info) throw Error("Unknown Thread");
      log(
        id +
          " · " +
          JSON.stringify(info.path) +
          " · " +
          (info.model ?? status.model) +
          " " +
          info.effort +
          " · " +
          info.requests +
          " requests × " +
          info.output +
          " output tokens · " +
          (info.readOnly
            ? "read-only"
            : info.yolo
              ? "YOLO · edits and shell run automatically"
              : "review writes and shell"),
      );
      log(controls);
    }
    const display = v.detach ? undefined : render(client, view);
    await client.attach(view, display?.update);
    // A piped viewer can see EOF immediately. Finish the private review
    // requested by the initial state before interpreting any owner input.
    await display?.initialReview();
    if (v.prompt !== undefined) {
      const receipt = await client.submit(v.prompt);
      if (receipt.kind === "rejected") throw Error("Rejected — " + receipt.reason);
    }
    if (v.detach) return log(id);
    await interactive(client, view);
  } finally {
    client.close();
  }
}

main().catch((e: unknown) => {
  if (e instanceof TypeError && "code" in e && String(e.code).startsWith("ERR_PARSE_ARGS"))
    process.exitCode = 2;
  process.exitCode ||= 1;
  warn(
    e instanceof Error && e.name === "Error"
      ? e.message
      : "Weave Agent could not complete the request. See weave agent --help.",
  );
});
