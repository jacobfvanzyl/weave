// One raw connector per Git invocation. Pack data never passes through the
// line-oriented process API, output cursor, sqlite receipt or model stream.
import { spawn } from "node:child_process";
import { once } from "node:events";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { GitAccess, GitPeer } from "../connections/git.ts";
import type { Connector } from "./host.ts";

async function bytes(input: Readable, size: number, signal: AbortSignal) {
  for (;;) {
    signal.throwIfAborted();
    const chunk: Buffer | null = input.read(size);
    if (chunk) {
      if (chunk.length !== size) throw Error("Incomplete Git relay");
      return chunk.toString("ascii");
    }
    if (input.readableEnded || input.destroyed) throw Error("Disconnected Git relay");
    await once(input, "readable", { signal });
  }
}

type Route = {
  id: string;
  identity: string;
  access: GitAccess;
  connector: Connector;
  pending(unconfirmed: boolean): void;
};

async function invocation(route: Route, lifetime: AbortSignal) {
  const {
    id,
    identity,
    access,
    connector: [file, ...args],
  } = route;
  const child = spawn(file, args, { stdio: "pipe" });
  const link = new AbortController();
  const signal = AbortSignal.any([link.signal, lifetime]);
  const stop = () => link.abort();
  const aborted = new Promise<undefined>((resolve) =>
    signal.addEventListener("abort", () => resolve(undefined), { once: true }),
  );
  child.stderr.resume();
  child.once("error", stop);
  child.stdin.on("error", stop);
  child.stdout.on("error", stop);
  const closed = new Promise<void>((resolve) =>
    child.once("close", () => {
      stop();
      resolve();
    }),
  );
  let peer: GitPeer | undefined;
  let pending = false;
  let accepted = false;
  try {
    const header = "weave-compute/1\n";
    if ((await bytes(child.stdout, header.length, signal)) !== header) return false;
    child.stdin.write(
      JSON.stringify({ action: "gitForward", id, identity, reference: access.reference }) + "\n",
    );
    const kind = await bytes(child.stdout, 1, signal);
    if (kind !== "R" && kind !== "W") return false;
    accepted = true;
    const push = kind === "W";
    const deadline = setTimeout(stop, 120000);
    const check = setInterval(() => {
      if (!access.active()) stop();
    }, 100);
    try {
      const opening = access.open(push ? "receive-pack" : "upload-pack", signal).then((opened) => {
        // The broker can finish opening a peer after the caller left.
        // Always consume its private receipt and close a late response.
        opened.acknowledged.catch(stop);
        if (signal.aborted) {
          opened.close();
          return;
        }
        return opened;
      });
      peer = await Promise.race([opening, aborted]);
      if (!peer || signal.aborted || !access.active()) return false;
      // Save *before* admitting request bytes. A crash, cancellation or
      // missing receipt after this point cannot authorize a second push.
      if (push) {
        pending = true;
        route.pending(true);
      }
      peer.input.on("error", stop);
      child.stdout.pipe(peer.input);
      await Promise.race([
        aborted,
        Promise.all([pipeline(peer.output, child.stdin, { end: false, signal }), peer.acknowledged]),
      ]);
      if (signal.aborted) return false;
      if (push) route.pending(false);
      child.stdin.end();
      await Promise.race([closed, aborted]);
      return true;
    } finally {
      clearTimeout(deadline);
      clearInterval(check);
    }
  } catch {
    // A denied or unavailable service fails just this helper. Never let
    // another invocation obscure a missing mutation acknowledgement.
    return accepted && !pending;
  } finally {
    child.kill();
    peer?.close();
    await closed;
  }
}

// No timer polls the repository. The Host blocks until a verified member
// of this process group starts Git, the command exits or the link closes.
export function gitRelay(route: Route) {
  const lifetime = new AbortController();
  const stop = () => lifetime.abort();
  const serve = async () => {
    while (!lifetime.signal.aborted && (await invocation(route, lifetime.signal))) {
      // Only a new helper can request a new pack.
    }
  };
  // Connection loss closes the helper. Only recovery of the original
  // process can open a fresh relay. Never resend a pack or an argv.
  const done = serve().catch(stop);
  return { id: route.id, stop, done };
}
