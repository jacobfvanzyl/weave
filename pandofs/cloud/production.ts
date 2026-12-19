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
import type { FileFailure, FileRequest, FileStream } from "../../durable/cloud/file-stream.ts";
import type { Base, Copies, Publication } from "../../durable/cloud/checkout.ts";
import type { Store, Page, Part, Pending } from "../../durable/cloud/replica/store.ts";
import { filesOnly, selection } from "../../durable/native/selection.ts";
import { Fly, flyOffer } from "../../durable/cloud/fly.ts";
import { processTools } from "../../durable/native/processes.ts";
import type { AgentRequest } from "../../durable/processes/contract.ts";
import type { ProcessAction, TreeAction } from "../../protocol/thread/v2.ts";
import { Buffer } from "node:buffer";
import { validateCopy } from "../../durable/cloud/transfer.ts";
import { archive } from "../../durable/cloud/archive.ts";
import { importPage } from "../../durable/cloud/replica/import.ts";
import { pairedFiles } from "./paired.ts";
import { allowed } from "./path.ts";

export { default, ModelGrant } from "../../durable/cloud/entry.ts";

const tree = "working";
const genesis = "weave-empty-v1";
type Live = Env & {
  COMPUTE?: DurableObjectNamespace<Compute>;
  BUCKET: R2Bucket;
  TREES: DurableObjectNamespace<Tree>;
};
function configured(env: Partial<Live>): env is Live {
  return !!env.TREES && !!env.BUCKET;
}

function binding(env: Env) {
  if (!configured(env)) throw Error("Working Tree unavailable");
  return env.TREES.getByName(tree);
}

const status = (base: Base) => ({ tree, revision: base.revision, revisionId: base.revisionId });
type Inspection = "initialize" | "status" | "verify";

function compute(env: Env) {
  if (configured(env) && env.MODEL_SEAL) return env.COMPUTE?.getByName("personal");
}

export class Compute extends DurableObject<Live> {
  private fly: Fly;
  constructor(ctx: DurableObjectState, env: Live) {
    super(ctx, env);
    if (!env.COMPUTE || !env.MODEL_SEAL || !ctx.id.equals(env.COMPUTE.idFromName("personal")))
      throw Error("Unavailable");
    this.fly = new Fly(
      ctx.storage,
      {
        current: () => binding(env).current(),
        forLaunch: () => binding(env).forLaunch(),
        checkout: (base) => binding(env).checkout(base),
        publish: (data) => binding(env).publish(data),
        manifest: (input) => binding(env).manifest(input),
        readFiles: (input) => binding(env).readFiles(input),
        openFile: (input) => binding(env).stream(input),
        stage: (input) => binding(env).stage(input),
        stagePart: (input) => binding(env).stagePart(input),
        commit: (input) => binding(env).commit(input),
        proof: (input) => binding(env).proof(input),
      },
      env.MODEL_SEAL,
    );
  }
  owner(method: string, data: unknown) {
    return this.fly.owner(method, data);
  }
  person(action: ProcessAction) {
    return this.fly.person(action);
  }
  agent(id: string, request: AgentRequest) {
    return this.fly.agent(id, request);
  }
  alarm() {
    return this.fly.alarm();
  }
}

export class Dispatcher extends Basic {
  protected override hasProcesses() {
    return !!compute(this.env);
  }
  protected override async process(action: ProcessAction) {
    const port = compute(this.env);
    if (!port) throw Error("No Computer");
    return port.person(action);
  }
  protected override async owner(method: string, params: unknown): Promise<unknown> {
    if (method.startsWith("compute/")) {
      const port = compute(this.env);
      if (!port) throw Error("Computer unavailable");
      return port.owner(method, params);
    }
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
    if (method === "tree/import" && configured(this.env)) return importPage(binding(this.env), params);
    if (Object.keys(params).length === 0) {
      if (method === "tree/verify") return binding(this.env).inspect("verify");
      if (method === "tree/status") return binding(this.env).inspect("status");
      if (method === "tree/prepare-computer" && compute(this.env)) {
        const ready = await binding(this.env).forLaunch();
        return ready ? status(ready) : null;
      }
    }
    throw Error("Unknown Working Tree request");
  }
  protected override hasTree() {
    return configured(this.env);
  }
  protected override openFile = (request: FileRequest) => binding(this.env).stream(request);
  protected override async tree(action: TreeAction) {
    return binding(this.env).paired(action);
  }
}

// R2 holds every revision and operation receipt. The object orders head
// changes from devices, Pi tools and publication from a Computer.
// An in-flight operation can be interrupted and must be retried unchanged.
export class Tree extends DurableObject<Live> implements Copies, Store {
  private tail: Promise<void> = Promise.resolve();
  private pages: Promise<void> = Promise.resolve();
  private earliest = 0;
  private opened?: PrivateRepository;
  private streams = 0;
  private async open() {
    if (this.opened) return this.opened;
    const repo = privateRepository({
      bucket: this.env.BUCKET,
      tree,
      allowPath: allowed,
      stagingScope: "personal-working-v1",
    });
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
      pairedFiles(new TreeClient(tree, repo.request), action, (input) => repo.browseAt(input)),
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
  // The published revision is immutable. Hold the head queue only through
  // selection, never while waiting for the remote reader. Each stream can
  // have a verified block and a prefetched block resident in this isolate.
  async stream(input: FileRequest): Promise<FileStream | FileFailure> {
    if (!allowed(input.path)) return 403;
    if (this.streams >= 2) return 429;
    this.streams++;
    try {
      const file = await this.order(false, async (repo) => {
        const revision = input.revision ?? (await repo.head()).revisionId;
        return repo.openFile({
          revision: revision as PrivateBase["revisionId"],
          path: input.path,
          offset: input.offset,
        });
      });
      // A native byte stream carries backpressure and cancellation over
      // RPC. Files larger than the RPC message size never cross as a value.
      const { readable, writable } = new IdentityTransformStream();
      void file.body
        .pipeTo(writable)
        .catch(() => {})
        .finally(() => this.streams--);
      return { ...file, body: readable };
    } catch (error) {
      this.streams--;
      if (error instanceof TreeError) {
        if (error.code === "range") return 416;
        if (error.code === "missing" || error.code === "not_file") return 404;
        if (error.code === "forbidden") return 403;
        if (error.code === "invalid") return 400;
      }
      return 503;
    }
  }
  // Limit transfer memory to one page. These calls use an exact retained
  // base and only write immutable objects. Release the head queue after
  // opening the repository so devices can read and save during a transfer.
  // Only commit can advance the head and it must still match the base.
  private page<T>(fn: (repo: PrivateRepository) => Promise<T>) {
    const task = this.pages.then(async () => {
      const repo = await this.order(false, async (repo) => repo);
      return fn(repo);
    });
    this.pages = task.then(
      () => {},
      () => {},
    );
    return task;
  }
  // Only internal bindings and the authenticated owner may access the
  // transfer surface. The Thread and device APIs never accept staged data.
  manifest(input: Parameters<Store["manifest"]>[0]) {
    return this.page((repo) => repo.manifest({ ...input, base: input.base as PrivateBase }));
  }
  readFiles(input: Parameters<Store["readFiles"]>[0]) {
    return this.page((repo) => repo.readFiles({ ...input, base: input.base as PrivateBase }));
  }
  stagePart(input: Part) {
    return this.page((repo) => repo.stagePart({ ...input, base: input.base as PrivateBase }));
  }
  stage(input: Page) {
    return this.page((repo) =>
      repo.stage({
        ...input,
        base: input.base as PrivateBase,
        changes: input.changes.map((c) =>
          c.kind === "copy" ? { ...c, source: { ...c.source, base: c.source.base as PrivateBase } } : c,
        ),
      }),
    );
  }
  commit(input: Pending) {
    return this.order(true, (repo) => repo.commit({ ...input, base: input.base as PrivateBase }));
  }
  proof(input: Pending) {
    return this.order(false, (repo) => repo.proof({ ...input, base: input.base as PrivateBase }));
  }
  // Validate a revision before owner allocation and before quoting work.
  // Cache only the immutable ID. Never return file contents in a plan.
  private eligible?: string;
  forLaunch() {
    return this.order(false, async (repo) => {
      const base = await repo.head();
      if (this.eligible !== base.revisionId) {
        const copy = await repo.checkout(base);
        try {
          validateCopy(copy.files);
        } catch {
          return null;
        }
        this.eligible = base.revisionId;
      }
      return base;
    });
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
      validateCopy(files);
      const result = await repo.publish({ base: base as PrivateBase, operation, files });
      if (result.kind === "published") {
        const receipt = await repo.receipt(operation);
        if (
          !receipt ||
          receipt.revision !== result.head.revision ||
          receipt.revisionId !== result.head.revisionId
        )
          throw Error("Publication unconfirmed");
        // A receipt alone does not prove which bytes won. Verify the
        // retained revision even if a subsequent edit has advanced head.
        const copy = await repo.checkout(result.head);
        const expected = new Map(files.map((file) => [file.path, file]));
        if (
          expected.size !== files.length ||
          copy.files.length !== expected.size ||
          !copy.files.every((f) => {
            const match = expected.get(f.path);
            return match && match.executable === f.executable && Buffer.from(match.bytes).equals(f.bytes);
          })
        )
          throw Error("Publication does not match stopped snapshot");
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
    const managed = !!compute(env);
    // The lazy Linux placement does not touch a Sprite for chat or file
    // tools. An explicit Files only selection still denies shell launches.
    const defaults = managed ? flyOffer.defaults : selection(direct);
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
          resources: () => (managed ? [direct, ...flyOffer.options] : [direct]),
          ...(managed
            ? {
                processes: processTools(
                  {
                    person: async () => {
                      throw Error("Owner required");
                    },
                    agent: async (thread, request) => {
                      const reply = await compute(env)!.agent(thread, request);
                      try {
                        return structuredClone(reply);
                      } finally {
                        reply[Symbol.dispose]?.();
                      }
                    },
                  },
                  id,
                ),
              }
            : {}),
          session: () => null,
          files: nativeFiles((t) =>
            t === tree && configured(env) ? { id: "personal-files-v1", files, writable: true } : undefined,
          ),
        };
      },
    };
  }
}
