// One personal Working Tree. Only the service owns the dedicated R2 binding.
// No empty-store fallback on read, including after a Durable Object restart.
import { DurableObject } from "cloudflare:workers";
import { privateRepository, type PrivateBase, type PrivateRepository } from "@pandofs/contracts/private";
import { TreeClient, TreeError, type TreeRequest } from "@pandofs/contracts/sdk";
import { nativeFiles } from "../files.ts";
import { WorkingTree } from "../working-tree.ts";
import { Authority as Plain, Dispatcher as Basic } from "../../durable/cloud/entry.ts";
import type { Placement } from "../../durable/cloud/authority.ts";
import type { Env } from "../../durable/cloud/dispatcher.ts";
import type { Base, Copies, Publication } from "../../durable/cloud/checkout.ts";
import { filesOnly, selection } from "../../durable/native/selection.ts";
import type { TreeAction } from "../../protocol/thread/v2.ts";
import { archive } from "../../durable/cloud/archive.ts";
import { pairedFiles } from "./paired.ts";
import { allowed } from "./path.ts";

export { default, ModelGrant } from "../../durable/cloud/entry.ts";

const tree = "working";
const genesis = "weave-empty-v1";
type Live = Env & { BUCKET: R2Bucket; TREES: DurableObjectNamespace<Tree> };
function configured(env: Partial<Live>): env is Live {
  return !!env.TREES && !!env.BUCKET;
}

function binding(env: Env) {
  if (!configured(env)) throw Error("Working Tree unavailable");
  return env.TREES.getByName(tree);
}

const status = (base: Base) => ({ tree, revision: base.revision, revisionId: base.revisionId });
type Inspection = "initialize" | "status" | "verify";

export class Dispatcher extends Basic {
  protected override async owner(method: string, params: unknown): Promise<unknown> {
    if (!method.startsWith("tree/")) return super.owner(method, params);
    if (!params || typeof params !== "object" || Array.isArray(params)) throw Error("Invalid input");
    if (
      method === "tree/initialize" &&
      Object.keys(params).length === 1 &&
      "confirm" in params &&
      params.confirm === "initialize-empty"
    )
      return binding(this.env).inspect("initialize");
    if (method === "tree/archive" && configured(this.env)) return archive(this.env.BUCKET, params);
    if (Object.keys(params).length === 0) {
      if (method === "tree/verify") return binding(this.env).inspect("verify");
      if (method === "tree/status") return binding(this.env).inspect("status");
    }
    throw Error("Unknown Working Tree request");
  }
  protected override hasTree() {
    return configured(this.env);
  }
  protected override async tree(action: TreeAction) {
    return binding(this.env).paired(action);
  }
}

// R2 holds every revision and operation receipt. The object orders access,
// including device changes, Pi tools and publication from a Computer.
// An in-flight operation can be interrupted and must be retried unchanged.
export class Tree extends DurableObject<Live> implements Copies {
  private tail: Promise<void> = Promise.resolve();
  private earliest = 0;
  private opened?: PrivateRepository;
  private async open() {
    if (this.opened) return this.opened;
    const repo = privateRepository({ bucket: this.env.BUCKET, tree, allowPath: allowed });
    // Only continuity evidence lives here. A fresh installation can still
    // reconstruct all files, history and receipts from the bucket alone.
    const anchor = await this.ctx.storage.get<PrivateBase>("last-confirmed");
    if (anchor) {
      const head = await repo.head();
      if (
        head.revision < anchor.revision ||
        (head.revision === anchor.revision && head.revisionId !== anchor.revisionId)
      )
        throw Error("Working Tree rolled back");
      if (head.revision > anchor.revision)
        await repo.request({ kind: "changes", tree, after: anchor.revisionId, waitMs: 0 });
    }
    if (!anchor) {
      try {
        await this.ctx.storage.put("last-confirmed", await repo.head());
      } catch (error) {
        if (!(error instanceof TreeError) || !["uninitialized", "initializing"].includes(error.code))
          throw error;
      }
    }
    this.opened = repo;
    return repo;
  }
  private order<T>(write: boolean, fn: (repo: PrivateRepository) => Promise<T>) {
    const task = this.tail.then(async () => {
      if (!configured(this.env) || !this.ctx.id.equals(this.env.TREES.idFromName(tree)))
        throw Error("Unknown Working Tree");
      const repo = await this.open();
      if (!write) return fn(repo);
      // R2 limits concurrent updates to one key. The condition on the
      // authoritative head, not this in-memory delay, enforces correctness.
      const delay = this.earliest - Date.now();
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, Math.min(1050, delay)));
      try {
        const result = await fn(repo);
        await this.ctx.storage.put("last-confirmed", await repo.head());
        return result;
      } finally {
        this.earliest = Date.now() + 1050;
      }
    });
    this.tail = task.then(
      () => {},
      () => {},
    );
    return task;
  }
  inspect(action: Inspection) {
    return this.order(action === "initialize", async (repo) => {
      if (action === "initialize") {
        for (let attempt = 0; ; attempt++) {
          try {
            await repo.initialize({ operation: genesis, files: [] });
            break;
          } catch (e) {
            if (
              !(e instanceof TreeError) ||
              !["initializing", "unavailable"].includes(e.code) ||
              attempt >= 2
            )
              throw e;
            await new Promise((resolve) => setTimeout(resolve, 1200 * 2 ** attempt));
          }
        }
      }
      return status(action === "verify" ? await repo.verify() : await repo.head());
    });
  }
  paired(action: TreeAction) {
    return this.order(action.kind !== "list" && action.kind !== "read", (repo) =>
      pairedFiles(new TreeClient(tree, repo.request), action),
    );
  }
  async scoped(input: TreeRequest) {
    try {
      const value = await this.order("operation" in input, (repo) => repo.request(input));
      return { value };
    } catch (e) {
      return { error: e instanceof TreeError ? e.code : "unavailable" };
    }
  }
  current() {
    return this.order(false, (repo) => repo.head());
  }
  checkout(base: Base) {
    return this.order(false, async (repo) => {
      const copy = await repo.checkout(base as PrivateBase);
      const latest = await repo.head();
      if (latest.revision !== copy.revision || latest.revisionId !== copy.revisionId)
        throw Error("Stale checkout");
      return copy;
    });
  }
  publish({ base, operation, files }: Publication) {
    return this.order(true, async (repo) => {
      if (!/^computer-[a-zA-Z0-9_.-]{1,100}$/.test(operation)) throw Error("Bad publication");
      const result = await repo.publish({ base: base as PrivateBase, operation, files });
      if (result.kind === "published") {
        const receipt = await repo.receipt(operation);
        if (
          !receipt ||
          receipt.revision !== result.head.revision ||
          receipt.revisionId !== result.head.revisionId
        )
          throw Error("Publication unconfirmed");
      }
      return result;
    });
  }
}

const direct = filesOnly("files", tree, "Working Tree");
export class Authority extends Plain {
  protected override async placement(id: string, child: boolean): Promise<Placement> {
    const plain = await super.placement(id, child);
    const env = this.env;
    if (child || !configured(env)) return plain;
    const defaults = selection(direct);
    return {
      grant: plain.grant,
      resources: defaults,
      services(sql) {
        const client = new TreeClient(tree, async (input) => {
          const response = await binding(env).scoped(input);
          if ("error" in response) throw new TreeError(response.error!);
          return response.value;
        });
        const files = new WorkingTree(client, {
          exec: sql,
          prepare: (q) => ({ get: (...args) => sql(q, ...args)[0], run: (...args) => sql(q, ...args) }),
        });
        return {
          defaults,
          resources: () => [direct],
          session: () => null,
          files: nativeFiles((t) =>
            t === tree && configured(env) ? { id: "personal-files-v1", files, writable: true } : undefined,
          ),
        };
      },
    };
  }
}
