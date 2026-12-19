// Opt-in bridge for single-Computer commands. The caller supplies
// placement and grant checks. Only start can create a new process.
import { EnvironmentUnavailable, PublicationConflict, SpawnRefused } from "../../protocol/compute/index.ts";
import type { ComputeProvider, Lease, Output, Program } from "../../protocol/compute/index.ts";
import { isDeepStrictEqual } from "node:util";
import type { Operation, Receipt, Service, Target } from "../../protocol/compute/service.ts";
import type { LeasedProvider } from "./leased.ts";
import { TransferPending } from "./receipts.ts";

// Bind an already resolved Computer to one grant. The caller owns policy,
// including selecting the grant and rechecking it when approval arrives.
// A new provider cannot substitute a different installation after restart.
export function shellService<T extends Operation = Operation>(
  provider: LeasedProvider,
  policy: Pick<Service<T>, "resolve" | "describe" | "authorized">,
): Service<T> {
  const { tree, placement } = provider.binding();
  const { environment } = placement;
  const bridge = commands(provider);
  const access = provider.permission;
  const active = () => !access || access.active();
  const matches = (target: Target) => target.tree === tree && isDeepStrictEqual(target.placement, placement);
  return {
    caller: access?.caller,
    resolve(selection) {
      if (!active()) return null;
      const target = policy.resolve(selection);
      if (
        !target ||
        target.tree !== tree ||
        (target.environment && target.environment !== environment.id) ||
        (target.placement && !matches(target))
      )
        return null;
      return { ...target, placement: structuredClone(placement) };
    },
    describe: (op) =>
      policy.describe(op) +
      " · " +
      environment.id +
      "@" +
      environment.version +
      (access ? " · " + access.description : ""),
    authorized: (op) => matches(op.target) && active() && policy.authorized(op),
    start: (op) =>
      matches(op.target) && active() ? bridge.start(op) : { state: "failed", text: "Placement unavailable" },
    reconcile: (op) => (matches(op.target) ? bridge.reconcile(op) : null),
    publish: (op) => (matches(op.target) ? bridge.publish(op) : null),
  };
}

// Keep a bounded preview in the tool result. Decode each byte stream independently.
function preview(output: readonly Output[]) {
  const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder(), terminal: new TextDecoder() };
  let remaining = 32 * 1024;
  let text = "";
  for (const { stream, bytes } of output) {
    text += decoders[stream].decode(bytes.subarray(0, remaining), { stream: true });
    remaining -= bytes.length;
    if (remaining < 0) break;
  }
  for (const decoder of Object.values(decoders)) text += decoder.decode();
  return remaining < 0 ? text + "\n[output truncated]" : text;
}

type Controls = {
  current?: () => boolean;
  // A controller may retain a detached lease after verified publication.
  retain?: (lease: Lease) => boolean;
};

export function program({ name, args }: Pick<Operation, "name" | "args">): Program | undefined {
  if (name === "weave_terminal") {
    const shell = args.shell ?? "bash";
    const command = args.script;
    if (command !== undefined && (typeof command !== "string" || !command.trim() || command.includes("\0")))
      return;
    if (typeof shell === "string" && /^(?:bash|sh|zsh)$/.test(shell))
      return {
        mode: "terminal",
        shell: "/bin/" + shell,
        size: { columns: 100, rows: 30 },
        ...(command ? { command } : {}),
      };
  }
  if (
    name === "weave_shell" &&
    typeof args.command === "string" &&
    args.command &&
    !args.command.includes("\0")
  )
    return { mode: args.background === true ? "background" : "command", command: args.command };
}

export function commands(provider: ComputeProvider, controls: Controls = {}) {
  async function release(lease: Lease, published = false) {
    await provider.detach(lease);
    if (published && controls.retain?.(lease)) return;
    await provider.release(lease);
  }

  async function reconcile({ key }: Pick<Operation, "key">): Promise<Receipt> {
    const run = await provider.reconcile(key);
    if (!run) return { state: "unknown" };
    if (!run.exit) return { state: "retry" };
    return { state: "publish" };
  }

  return {
    async start(op: Pick<Operation, "key" | "name" | "args" | "target">): Promise<Receipt> {
      const { tree, revision, placement, directory = "" } = op.target;
      const launch = program(op);
      const { shared, limitMs } = op.target.decision ?? {};
      if (!tree || revision == null || !placement || !launch)
        return { state: "failed", text: "Missing shell binding" };
      let lease: Lease;
      try {
        lease = await provider.acquire({
          ...placement,
          tree,
          revision,
          directory,
          key: op.key,
          program: launch,
          ...(shared ? { shared } : {}),
          ...(limitMs ? { limitMs } : {}),
        });
      } catch (error) {
        if (error instanceof SpawnRefused)
          return { state: "failed", text: "Command refused before execution" };
        throw error;
      }
      try {
        await provider.prepare(lease, controls.current);
        if (controls.current && !controls.current()) throw new SpawnRefused("Original grant unavailable");
        await provider.attach(lease);
      } catch (error) {
        if (error instanceof TransferPending) return { state: "retry" };
        await release(lease);
        return {
          state: "failed",
          text: error instanceof EnvironmentUnavailable ? error.message : "Computer or revision unavailable",
        };
      }
      try {
        await provider.spawn(lease, controls.current);
      } catch (error) {
        if (error instanceof SpawnRefused) {
          await release(lease);
          return {
            state: "failed",
            text:
              error instanceof EnvironmentUnavailable ? error.message : "Command refused before execution",
          };
        }
        // The process may own the only copy of an edit. Keep the lease.
      }
      return reconcile(op);
    },
    reconcile,
    async publish({ key }: Pick<Operation, "key">): Promise<Receipt> {
      const run = await provider.reconcile(key);
      if (!run?.exit) return { state: "unknown" };
      const { handle, exit } = run;
      let revision;
      try {
        revision = run.published ?? (await provider.checkpoint(handle));
      } catch (error) {
        // A conflict retains the dirty replica. A transient error retries
        // publication alone, without repeating the command.
        if (error instanceof TransferPending) return { state: "retry" };
        if (error instanceof PublicationConflict) return { state: "unknown" };
        throw error;
      }
      const text = preview((await provider.observe(handle, 0)).output);
      await release(handle.lease, true);
      if (run.unconfirmed) return { state: "unknown", revision };
      if (exit.kind === "cancelled") return { state: "cancelled", revision, text };
      if (exit.code !== 0)
        return { state: "failed", revision, text: "Exit " + exit.code + (text ? "\n" + text : "") };
      return { state: "succeeded", revision, text: text || "Exit 0" };
    },
  };
}
