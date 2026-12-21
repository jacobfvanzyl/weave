// The authority is provided by the embedding. A caller may supply a tree ID
// and pin but never a bucket, publisher, origin, callback, grant or path.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import {
  hostedTransport,
  type HostedBinding,
  type HostedCall,
  type HostedPair,
  type HostedRequest,
  type HostedResult,
  type ReplicaRequest,
  type ReplicaResult,
} from "@pandofs/contracts/hosted";
import type { PrivateBase } from "@pandofs/contracts/private";
import type { Binding, Work } from "../../compute/contract/machine.ts";
import { allowed, check, hash, packet, privateDir, rootID, type Guard } from "./helper.ts";
import { policy, safe, type Source } from "./selection.ts";
import type { Run } from "./state.ts";
export type Hosted = Extract<Work, { kind: "hosted" }>;
export type Repositories = ReadonlyMap<string, HostedBinding>;
export type Decision = { root: string; deletes: { left: string[]; right: string[] }; changed: string[] };
export class Advanced extends Error {}
export function input(w: Hosted): PrivateBase {
  return { revision: w.revision, revisionId: w.revisionId as PrivateBase["revisionId"] };
}
async function execute<T>(
  binary: string,
  root: string,
  state: string,
  command: HostedRequest | ReplicaRequest,
  call: (q: HostedCall) => Promise<unknown>,
  current: Guard,
) {
  allowed(current);
  const before = rootID(root);
  const child = spawn(binary, ["--hosted", root, state], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {},
    timeout: 300000,
  });
  const closed = once(child, "close");
  void closed.catch(() => {});
  child.stderr.resume();
  child.stdin.on("error", () => child.kill("SIGKILL"));
  try {
    child.stdin.write(packet(command));
    const parts: Buffer[] = [];
    let total = 0,
      answer: T | undefined;
    for await (const b of child.stdout) {
      let pos = 0;
      while (pos < b.length) {
        const end = b.indexOf(10, pos),
          next = end < 0 ? b.length : end + 1;
        total += next - pos;
        check(!answer && total <= 16 << 20);
        parts.push(b.subarray(pos, next));
        pos = next;
        if (end < 0) continue;
        const envelope = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(Buffer.concat(parts)));
        parts.length = 0;
        total = 0;
        check(Object.keys(envelope).length === 1);
        if (envelope.ask) {
          allowed(current);
          const reply = await call(envelope.ask);
          allowed(current);
          child.stdin.write(packet({ reply }));
        } else {
          check(envelope.result);
          answer = envelope.result;
          child.stdin.end();
        }
      }
    }
    const [code] = await closed;
    check(code === 0 && answer && total === 0 && rootID(root) === before, "Hosted transfer interrupted");
    allowed(current);
    return answer;
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    await closed.catch(() => {});
  }
}

export class HostedDirectory {
  readonly #operation: string;
  readonly #work: Hosted;
  readonly #source: Source;
  readonly #current: Guard;
  readonly #binding: HostedBinding;
  constructor(
    readonly binary: string,
    repositories: Repositories,
    b: Binding,
    source: Source,
    current: Guard,
  ) {
    check(b.work.kind === "hosted");
    const right = repositories.get(b.work.tree);
    check(right && right.tree === b.work.tree);
    this.#operation = hash(JSON.stringify([b.id, b.identity, b.computer, b.work]));
    this.#binding = right;
    this.#work = b.work;
    this.#current = current;
    this.#source = source;
  }
  static source(home: string, b: Binding): Source {
    const dir = privateDir(join(home, "hosted", hash(b.id), "copy"));
    return { root: dir, identity: rootID(dir) };
  }
  // Recreate the guard after restart. A page, token or deletion cannot be
  // approved by another command, or by a partial page sequence.
  #transport(approved?: Decision) {
    const binding = this.#binding;
    let key: string | undefined,
      ready = false;
    let writes: string[] = [],
      deletes: string[] = [];
    return hostedTransport({
      right: {
        ...binding,
        authorize: async (q) => {
          allowed(this.#current);
          if ("base" in q && !equal(q.base, input(this.#work))) return false;
          if (q.kind === "guard" || q.kind === "publish") {
            if (!approved) return false;
            const token = JSON.stringify([q.operation, q.token, q.base.revision, q.base.revisionId]);
            if (q.kind === "guard") {
              if (q.first) {
                ready = false;
                key = token;
                writes = [];
                deletes = [];
              }
              if (
                !key ||
                key !== token ||
                ready ||
                q.deleteCount < 0 ||
                q.deleteCount > q.paths.length ||
                !q.paths.every(safe)
              )
                return false;
              deletes.push(...q.paths.slice(0, q.deleteCount));
              writes.push(...q.paths.slice(q.deleteCount));
              if (q.last) {
                ready = equal(deletes, approved.deletes.right) && equal(writes, approved.changed);
                if (!ready) return false;
              }
            } else if (!ready || key !== token) return false;
          }
          return (await binding.authorize(q)) === true && this.#current();
        },
      },
    });
  }
  async #replica(command: ReplicaRequest["command"]) {
    const root = this.#source.root;
    check(rootID(root) === this.#source.identity);
    return execute<ReplicaResult>(
      this.binary,
      root,
      root + "-initial",
      { kind: "replica", version: 1, tree: this.#work.tree, command },
      this.#transport(),
      this.#current,
    );
  }
  async hydrate() {
    const base = input(this.#work);
    const result = await this.#replica({
      kind: "attach",
      binding: this.#operation,
      filter: policy,
      mode: "hydrate",
      base,
      packed: true,
    });
    check(equal(result.base, base) && !result.dirty && !result.blocked.length && !result.conflicts.length);
    await this.verify();
  }
  async verify() {
    const base = input(this.#work);
    const result = await this.#replica({ kind: "verifyPin", binding: this.#operation, base });
    if (result.readiness !== "live" || !equal(result.pin, base))
      throw new Advanced("A different revision is current");
  }
  async publish(run: Run, save: () => void) {
    const root = this.#source.root;
    const pair: HostedPair = {
      version: 1,
      scope: run.scope,
      pair: run.pair,
      operation: this.#operation,
      filter: policy,
      right: { tree: this.#work.tree, base: input(this.#work) },
      quiescent: true,
      deltas: true,
    };
    const invoke = async (q: HostedRequest) => {
      const r = await execute<HostedResult>(
        this.binary,
        root,
        root + "-final",
        q,
        this.#transport(run.decision),
        this.#current,
      );
      check(r.version === 1 && r.operation === this.#operation);
      if (r.state === "conflict" || r.state === "stale") throw new Advanced("Hosted conflict");
      return r;
    };
    const retry = !!run.decision;
    if (!run.decision) {
      const plan = await invoke({ ...pair, kind: "plan" });
      check(
        plan.state === "ready" &&
          plan.root &&
          plan.root === run.base &&
          plan.deletes &&
          plan.changed &&
          plan.changed.right.every(safe) &&
          plan.deletes.right.every(safe),
        "Unexpected publication",
      );
      run.decision = { root: plan.root, deletes: plan.deletes, changed: plan.changed.right };
      save();
    }
    const pins = { ...pair, expectedRoot: run.decision.root, deletes: run.decision.deletes };
    const r = await invoke({ ...pins, kind: retry ? "recover" : "sync" });
    const accepted = r.accepted?.[1];
    check(
      r.state === "published" && r.complete && accepted && r.root === run.decision.root,
      "No confirmed publication",
    );
    const release = await invoke({ ...pins, kind: "release" });
    check(release.state === "released", "Publication changed locally");
    return accepted;
  }
}
