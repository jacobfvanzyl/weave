// One private repository per Working Tree. Only the service owns the dedicated R2 binding.
// No empty-store fallback on read, including after a Durable Object restart.
import { DurableObject } from "cloudflare:workers";
import { privateRepository, type PrivateBase, type PrivateRepository } from "@pandofs/contracts/private";
import { TreeClient, TreeError, type TreeRequest } from "@pandofs/contracts/sdk";
import { nativeFiles } from "../files.ts";
import { WorkingTree } from "../working-tree.ts";
import worker, { Authority as Plain, Dispatcher as Basic } from "../../durable/cloud/entry.ts";
import { dispatcher } from "../../durable/cloud/dispatcher.ts";
import { database } from "../../compute/cloud.ts";
import {
  parseFile,
  permitted,
  mutation,
  type FileIdentity,
  type FileAction,
} from "../../durable/mcp/files.ts";
import { serveFiles, publishing } from "./mcp.ts";
import { McpGate, mcpPath } from "../../durable/mcp/gate.ts";
import type { Permit, Publisher } from "../../durable/mcp/worktree.ts";
import { directPath } from "../../durable/cloud/direct.ts";
import { worktreeRoute, worktrees, type WorktreeCommand } from "../../durable/cloud/worktree.ts";
import { OAuthStore } from "../../durable/mcp/storage.ts";
import type { Placement } from "../../durable/cloud/authority.ts";
import type { PackedStore } from "../../durable/cloud/replica/packed.ts";
import type { ProjectStore } from "../../durable/cloud/project-files.ts";
import type { Env } from "../../durable/cloud/dispatcher.ts";
import type { FileFailure, FileRequest, FileStream } from "../../durable/cloud/file-stream.ts";
import type { Base, Copies, Publication } from "../../durable/cloud/checkout.ts";
import type { Store, Page, Part, Pending } from "../../durable/cloud/replica/store.ts";
import { filesOnly, selection } from "../../durable/native/selection.ts";
import { ComputerFleet } from "../../durable/cloud/fleet.ts";
import { personal, type Scope } from "../../durable/cloud/scope.ts";
import { verifier } from "../../compute/processes/grants/index.ts";
import { ownerAction } from "../../compute/processes/grants/ledger.ts";
import type { CommandAction, CommandResult, ComputeAction } from "../../protocol/thread/v2.ts";
import { linux } from "../../durable/cloud/linux.ts";
import { Computers } from "../../durable/cloud/machines.ts";
import { permanentOptions } from "../../durable/cloud/permanent.ts";
import { finishAttachment } from "../../durable/cloud/attachments.ts";
import { ProjectCompute } from "../../durable/cloud/project-compute.ts";
import { projects, original, projectId } from "../../durable/cloud/projects.ts";
import { Git } from "../../durable/cloud/git/controller.ts";
import { treeAction } from "../../durable/cloud/tree-action.ts";
import { DirectoryError } from "../../durable/native/templates.ts";
import { projectBucket, projectPrefix } from "./project-bucket.ts";
import { processTools } from "../../durable/native/processes.ts";
import type { Receipt } from "../../durable/native/types.ts";
import type { AgentRequest, Preview } from "../../durable/native/processes.ts";
import type {
  ProcessAction,
  TreeAction,
  TreeResult,
  DirectoryRequest,
  DirectoryReply,
  CloudProject,
  GitAction,
} from "../../protocol/thread/v2.ts";
import { Buffer } from "node:buffer";
import { validateCopy } from "../../durable/cloud/transfer.ts";
import { archive, flushInput, marker } from "../../durable/cloud/archive.ts";
import { TreeArchive } from "./archive.ts";
import { attachmentDelta } from "../../durable/cloud/replica/delta.ts";
import { importPage } from "../../durable/cloud/replica/import.ts";
import { pairedFiles } from "./paired.ts";
import { allowed } from "./path.ts";
import { uploadHeader, uploadType, type Lease, type UploadAck } from "../../durable/cloud/upload-lease.ts";
import { routeUpload } from "../../durable/cloud/upload.ts";
import { Uploads } from "./upload.ts";

export { ModelGrant } from "../../durable/cloud/entry.ts";

// No additional public paths unless explicitly enabled. Never forward an
// arbitrary URL, object name or private Compute method to the Dispatcher.
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/compute/host" || url.pathname === directPath) {
      const port = compute(env);
      if (
        !port ||
        (url.pathname === directPath && env.COMPUTE_MCP !== "enabled") ||
        url.origin !== env.PUBLIC_URL ||
        url.search ||
        url.hash ||
        (url.protocol !== "https:" && url.hostname !== "127.0.0.1")
      )
        return new Response(null, { status: 404 });
      return port.fetch(request);
    }
    if (url.pathname !== worktreeRoute && !mcpPath(url.pathname)) return worker.fetch(request, env);
    if (
      env.COMPUTE_MCP !== "enabled" ||
      !compute(env) ||
      (url.pathname === worktreeRoute && !!url.search) ||
      url.origin !== env.PUBLIC_URL ||
      url.hash ||
      (url.protocol !== "https:" && url.hostname !== "127.0.0.1")
    )
      return new Response(null, { status: 404 });
    if (
      url.pathname === worktreeRoute &&
      (request.headers.has(uploadHeader) || request.headers.get("Content-Type") === uploadType)
    )
      return routeUpload(request, env.MODEL_SEAL!, (scope, size, body) =>
        binding(env, scope.project).stageUpload(scope, size, body),
      );
    return dispatcher(env).fetch(request);
  },
} satisfies ExportedHandler<Env>;

import { genesis, options as treeOptions, threadClient } from "./draft.ts";
import { library, treeId, resourcePage } from "../../durable/cloud/library.ts";
import { forkTree } from "../../durable/cloud/fork.ts";
type Live = Env & {
  COMPUTE?: DurableObjectNamespace<Compute>;
  BUCKET: R2Bucket;
  TREES: DurableObjectNamespace<Tree>;
};
function configured(env: Partial<Live>): env is Live {
  return !!env.TREES && !!env.BUCKET;
}

function binding(env: Env, tree: string = original) {
  if (!configured(env)) throw Error("Working Tree unavailable");
  return env.TREES.getByName(tree);
}

const status = (base: Base, tree: string = original) => ({
  tree,
  revision: base.revision,
  revisionId: base.revisionId,
});
type Inspection = "initialize" | "status" | "verify";

function compute(env: Partial<Live>) {
  if (env.MODEL_SEAL) return env.COMPUTE?.getByName("personal");
}

export class Compute extends DurableObject<Live> {
  private commands: ProjectCompute;
  private machines: Computers;
  async fetch(request: Request) {
    try {
      if (new URL(request.url).pathname === directPath && this.env.COMPUTE_MCP === "enabled")
        return await this.commands.direct(request);
      return await this.machines.accept(request);
    } catch {
      return new Response(null, { status: 403 });
    }
  }
  webSocketMessage(socket: WebSocket, data: string | ArrayBuffer) {
    this.machines.message(socket, data);
  }
  webSocketClose(socket: WebSocket) {
    this.machines.close(socket);
  }
  webSocketError(socket: WebSocket) {
    this.machines.close(socket);
  }
  registered() {
    return this.machines.list();
  }
  constructor(ctx: DurableObjectState, env: Live) {
    super(ctx, env);
    if (!env.COMPUTE || !env.MODEL_SEAL || !ctx.id.equals(env.COMPUTE.idFromName("personal")))
      throw Error("Unavailable");
    this.machines = new Computers(ctx, env.PUBLIC_URL);
    this.commands = new ProjectCompute(
      ctx.storage,
      (scope, grants) =>
        new ComputerFleet(
          ctx.storage,
          (tree: string) => ({
            current: () => binding(env, tree).current(),
            forLaunch: () => binding(env, tree).forLaunch(),
            checkout: (base) => binding(env, tree).checkout(base),
            publish: (data) => binding(env, tree).publish(data),
            manifest: (input) => binding(env, tree).manifest(input),
            attachmentDelta: (from, to) => binding(env, tree).attachmentDelta(from, to),
            readFiles: (input) => binding(env, tree).readFiles(input),
            readPack: (input) => binding(env, tree).readPack(input),
            openFile: (input) => binding(env, tree).stream(input),
            stage: (input) => binding(env, tree).stage(input),
            stagePart: (input) => binding(env, tree).stagePart(input),
            commit: (input) => binding(env, tree).commit(input),
            proof: (input) => binding(env, tree).proof(input),
          }),
          env.MODEL_SEAL!,
          scope,
          grants,
          this.machines,
        ),
      this.machines,
    );
  }
  manage(action: ComputeAction, project?: Scope, verifier?: string) {
    return this.commands.manage(action, project, verifier);
  }
  linkDirect(who: Publisher, request: string, target: string) {
    if (this.env.COMPUTE_MCP !== "enabled") throw Error("Computer unavailable");
    return this.commands.linkDirect(who, request, target);
  }
  access(fingerprint: string, redeemFor?: string) {
    return this.commands.access(fingerprint, redeemFor);
  }
  fileScope(who: FileIdentity, status: boolean) {
    return this.commands.fileScope(who, status);
  }
  uploadDeadline(who: Permit) {
    return this.commands.uploadDeadline(who);
  }
  canPublish(who: Permit) {
    return this.commands.canPublish(who);
  }
  worktreeCommand(scope: Scope, run: WorktreeCommand) {
    return this.commands.worktreeCommand(scope, run);
  }
  command(action: CommandAction, project?: Scope, fingerprint?: string) {
    return this.commands.command(action, project, fingerprint);
  }
  external(fingerprint: string, action: unknown, project?: Scope) {
    return this.commands.external(fingerprint, action, project);
  }
  owner(method: string, data: unknown) {
    return this.commands.owner(method, data);
  }
  person(action: ProcessAction, project?: CloudProject) {
    return this.commands.person(action, project);
  }
  agent(id: string, request: AgentRequest, project?: CloudProject) {
    return this.commands.agent(id, request, project);
  }
  alarm() {
    return this.commands.alarm();
  }
}

export class Dispatcher extends Basic {
  private registry = projects(this.sql, this.atomic);
  private trees = library(this.sql, this.atomic, {
    create: (key, tree, template) => this.catalog.reserveTree(key, tree, template),
    links: () => this.catalog.projectLinks(),
    head: (id) => binding(this.env, id).current(),
    initialize: async (id, source) => {
      const target = binding(this.env, id);
      const head = await target.inspect("initialize");
      if (source)
        await forkTree(this.sql, id, binding(this.env, source.tree), source.base, target, {
          revision: head.revision,
          revisionId: head.revisionId,
        });
    },
  });
  protected override threadProject(id: string) {
    this.trees.adopt();
    return this.trees.describe(id, true);
  }
  override report(
    id: string,
    head: import("../../protocol/thread/v2.ts").Cursor,
    summary: import("../../durable/native/types.ts").OverviewUpdate,
    tree?: string | null,
  ) {
    this.atomic(() => {
      super.report(id, head, summary);
      if (tree !== undefined) this.trees.report(id, head.generation, head.entryId, tree);
    });
  }
  override treeOffers(thread: string) {
    const row = this.catalog.lookup(this.env.THREADS.idFromName(thread).toString());
    if (!row || row.parent || row.generation.startsWith("app/")) throw Error("Thread unavailable");
    return this.trees.visible().map(({ id, name, createdAt }) => ({ id, name, createdAt }));
  }
  override async materialized(thread: string, tree: string, write: boolean) {
    const row = this.catalog.lookup(this.env.THREADS.idFromName(thread).toString());
    if (!row || row.parent || row.generation.startsWith("app/")) throw Error("Thread unavailable");
    if (row.projectId === tree && this.trees.draft(thread, tree)) {
      if (!write) return false;
      await this.trees.materialize(thread, tree);
    }
    this.trees.get(tree);
    return true;
  }
  private async threadFiles(id: string, raw: TreeAction): Promise<TreeResult> {
    if (typeof id !== "string" || !/^wt-d_[\w-]{20}$/.test(id)) throw Error("Invalid Thread");
    const action = treeAction(raw);
    if (!action) return { kind: "refused", reason: "invalid" };
    const row = this.catalog.lookup(this.env.THREADS.idFromName(id).toString());
    if (!row || row.parent || row.generation.startsWith("app/")) throw Error("Thread unavailable");
    const selected = await this.env.THREADS.getByName(id).fileTarget();
    const tree = treeId.parse(selected);
    const client = threadClient(
      tree,
      (write) => this.materialized(id, tree, write),
      async (input) => {
        const reply = await binding(this.env, tree).scoped(input);
        if ("error" in reply) throw new TreeError(reply.error!);
        return reply.value;
      },
    );
    if (await this.materialized(id, tree, false)) return binding(this.env, tree).paired(action);
    return pairedFiles(client, action);
  }
  private uploads = worktrees(this.sql, this.registry, {
    upload:
      this.env.MODEL_SEAL && configured(this.env)
        ? {
            secret: this.env.MODEL_SEAL,
            deadline: (who) => compute(this.env)!.uploadDeadline(who),
            fence: (tree, owner, through) => binding(this.env, tree).fenceUpload(owner, through),
          }
        : undefined,
    allowed: (who) => compute(this.env)!.canPublish(who),
    command: ({ id, name }, run) => compute(this.env)!.worktreeCommand({ id, name }, run),
    initialize: async (project) => {
      if (!this.registry.list().length) await binding(this.env).inspect("status");
      await binding(this.env, project.id).inspect("initialize");
    },
    store: (id, who) => {
      const tree = binding(this.env, id);
      return {
        current: () => tree.current(),
        manifest: (input) => tree.manifest(input),
        readFiles: (input) => tree.readFiles(input),
        browsePage: (input) => tree.browsePage(input),
        stagePart: (input) => tree.stagePart(input),
        stage: (input) => tree.stage(input),
        stagePack: (input) => tree.stagePack(input),
        probePack: (input) => tree.probePack(input),
        sealPacks: (input) => tree.sealPacks(input),
        readPack: (input) => tree.readPack(input),
        commit: (input) => tree.commit(input, who),
        proof: (input) => tree.proof(input),
      };
    },
  });
  override acknowledgeUpload(ack: UploadAck) {
    return this.env.COMPUTE_MCP === "enabled" && this.uploads.acknowledge(ack);
  }
  private gate?: McpGate;
  private computeProject(id: string): Scope {
    return id === original ? personal : this.project(id);
  }
  private command(action: CommandAction, fingerprint?: string) {
    const port = compute(this.env);
    if (!port) throw Error("Compute unavailable");
    const selected = "tree" in action && action.tree != null ? this.computeProject(action.tree) : undefined;
    return finishAttachment<CommandResult>(() => port.command(action, selected, fingerprint));
  }
  private mcp() {
    if (this.env.COMPUTE_MCP !== "enabled" || !compute(this.env)) throw Error("MCP unavailable");
    return (this.gate ??= new McpGate(this.env.PUBLIC_URL, new OAuthStore(this.sql), {
      access: (fingerprint, redeemFor) => compute(this.env)!.access(fingerprint, redeemFor),
      publish: this.uploads.authorize,
      linkDirect: async (who, request, target) => ({
        ...(await compute(this.env)!.linkDirect(who, request, target)),
      }),
      status: this.uploads.status,
      projects: () => this.trees.visible().map(({ id, name }) => ({ id, name })),
      command: (fingerprint, action) => this.command(action, fingerprint),
      execute: (fingerprint, action, project) =>
        compute(this.env)!.external(
          fingerprint,
          action,
          project === undefined ? undefined : this.computeProject(project),
        ),
      files: (who, action) => {
        const project = this.computeProject(who.tree);
        return binding(this.env, project.id).mcp({ ...who, projectName: project.name }, action);
      },
    }));
  }
  override fetch(request: Request) {
    if (new URL(request.url).pathname === worktreeRoute && this.env.COMPUTE_MCP === "enabled")
      return this.uploads.handle(request);
    if (mcpPath(new URL(request.url).pathname)) return this.mcp().handle(request, this.ctx);
    return super.fetch(request);
  }
  // Private service only. All HTTP requests require the separate OAuth
  // exchange. A raw connection key is never accepted on the public route.
  async externalCompute(authorization: string, action: unknown) {
    try {
      const port = compute(this.env);
      if (port) return await port.external(verifier(authorization), action);
    } catch {
      // Neither secrets, validation inputs nor provider errors leave the port.
    }
    throw Error("Compute access unavailable");
  }
  private clientFeatures() {
    if (!this.hasProcesses()) return [];
    return [
      "computeV1",
      "computeGrantsV1",
      ...(this.env.COMPUTE_MCP === "enabled" ? ["personalLinksV1"] : []),
    ];
  }
  protected override features() {
    return [
      ...super.features(),
      ...this.clientFeatures(),
      "treeLibraryV1",
      "cloudProjectsV1",
      "projectFilesV1",
      "projectGitV1",
      "projectSyncV1",
    ];
  }
  protected override projectStore(id: string): ProjectStore {
    return binding(this.env, this.project(id).id);
  }
  protected override project(id: string) {
    this.trees.adopt();
    return this.trees.describe(projectId.parse(id));
  }
  protected override projects() {
    return this.registry
      .list()
      .map((p) => ({ ...p, updatedAt: p.createdAt, kind: "directory", locations: [] as never[] }));
  }
  protected override async directory(input: unknown): Promise<DirectoryReply> {
    const r = input as DirectoryRequest;
    const count = Object.keys(r).length;
    try {
      switch (r.kind) {
        case "library": {
          if (count !== 2 || !r.action || !this.hasTree()) throw Error();
          this.trees.adopt();
          if (r.action.kind === "threadFiles") {
            if (Object.keys(r.action).length !== 3) throw Error();
            return {
              kind: "library",
              result: { kind: "files", result: await this.threadFiles(r.action.threadId, r.action.action) },
            };
          }
          return { kind: "library", result: await this.trees.handle(r.action) };
        }
        case "projects": {
          if (count !== 1) throw Error();
          const projects = this.trees
            .visible()
            .filter((p) => p.id !== original)
            .map(({ id, name, createdAt }) => ({ id, name, createdAt }));
          const links = this.trees
            .list()
            .links.filter((l) => l.tree !== original)
            .map(({ threadId, tree }) => ({ threadId, project: tree }));
          return { kind: "projects", projects, links };
        }
        case "createProject": {
          if (!this.registry.list().length) await binding(this.env).inspect("status");
          const project = await this.registry.add(r, async (p) => {
            await binding(this.env, p.id).inspect("initialize");
          });
          return { kind: "project", key: r.key, project };
        }
        case "projectThread": {
          if (
            count !== ("template" in r ? 4 : 3) ||
            typeof r.key !== "string" ||
            (r.template != null && typeof r.template !== "string")
          )
            throw Error();
          const p = this.project(r.project);
          return {
            kind: "created",
            key: r.key,
            threadId: this.catalog.createInProject(r.key, p.id, r.template),
          };
        }
        case "projectGit": {
          if (count !== 3) throw Error();
          const project = this.project(r.project).id;
          const result = await binding(this.env, project).projectGit(r.action);
          return { kind: "projectGit", project, result };
        }
        case "projectTree": {
          const action = count === 3 ? treeAction(r.action) : null;
          if (!action) return { kind: "tree", result: { kind: "refused", reason: "invalid" } };
          const tree = binding(this.env, this.project(r.project).id);
          return { kind: "tree", result: await tree.paired(action) };
        }
        case "command": {
          if (count !== 2) throw Error();
          return { kind: "command", result: await this.command(r.action) };
        }
        case "compute": {
          const port = compute(this.env);
          if (!port || count !== 2) throw Error();
          const action = ownerAction.parse(r.action);
          if (action.kind === "lookup")
            return { kind: "compute", result: this.mcp().store.lookup(action.code) };
          const scope =
            action.kind === "issue" || action.kind === "connect"
              ? this.computeProject(action.project)
              : undefined;
          if (action.kind === "revoke") {
            // Close receipt delivery first. A disconnected Tree must never
            // prevent revocation of the actual grant or the OAuth link.
            const [fences, grant] = await Promise.allSettled([
              this.uploads.unlink?.(action.id),
              port.manage(action),
            ]);
            if (this.env.COMPUTE_MCP === "enabled") this.mcp().store.unlink(action.id);
            if (grant.status !== "fulfilled" || fences.status !== "fulfilled") throw Error();
            return { kind: "compute", result: grant.value };
          }
          const result =
            action.kind === "connect" || action.kind === "link"
              ? await this.mcp().store.link(action, (issue, verifier) => port.manage(issue, scope, verifier))
              : await port.manage(action, scope);
          return { kind: "compute", result };
        }
        case "projectProcess": {
          const port = compute(this.env);
          if (count !== 3 || !port || !["resources", "plan", "start"].includes(r.action.kind)) throw Error();
          return { kind: "process", result: await port.person(r.action, this.project(r.project)) };
        }
      }
    } catch (error) {
      return {
        kind: "error",
        message:
          error instanceof DirectoryError
            ? error.message
            : r.kind === "compute"
              ? "Compute request unavailable. Check the grant, limits and current plan."
              : r.kind === "command"
                ? "Command receipt unavailable. Retry the same request with its original key."
                : "Project request unavailable. Check the Project and retry the same request.",
      };
    }
    const reply = await super.directory(input);
    if (reply.kind === "features" && this.hasTree())
      reply.features.push(
        "treeLibraryV1",
        "cloudProjectsV1",
        "projectFilesV1",
        "projectGitV1",
        "projectSyncV1",
      );
    if (reply.kind === "features") reply.features.push(...this.clientFeatures());
    return reply;
  }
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
    if (!method.startsWith("tree/") && !method.startsWith("github/")) return super.owner(method, params);
    if (!params || typeof params !== "object" || Array.isArray(params)) throw Error("Invalid input");
    if (
      method === "tree/initialize" &&
      Object.keys(params).length === 1 &&
      "confirm" in params &&
      params.confirm === "initialize-empty"
    )
      return binding(this.env).inspect("initialize");
    if (configured(this.env) && ["tree/archive", "tree/archive-status", "tree/flush"].includes(method)) {
      const { project, ...data } = params as Record<string, unknown>;
      const id = project === undefined ? original : this.project(projectId.parse(project)).id;
      const tree = binding(this.env, id);
      if (method === "tree/flush") return tree.flushArchive(flushInput.parse(data).through);
      if (method === "tree/archive-status") {
        if (Object.keys(data).length) throw Error("Unexpected archive query");
        return tree.archiveStatus();
      }
      if (data.cursor === null || data.key === marker) await tree.requireArchive();
      return archive(this.env.BUCKET, data, projectPrefix(id));
    }
    if ("project" in params && configured(this.env)) {
      const { project, ...rest } = params;
      if (typeof project !== "string") throw Error("Unknown Project");
      const id = this.project(project).id;
      if (method.startsWith("github/")) return binding(this.env, id).ownerGit(method, rest);
      if (method === "tree/status" && !Object.keys(rest).length)
        return binding(this.env, id).inspect("status");
      if (method === "tree/verify" && !Object.keys(rest).length)
        return binding(this.env, id).inspect("verify");
      if (method === "tree/import") return importPage(binding(this.env, id), rest);
      throw Error("Unknown Project request");
    }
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
  protected override openFile = async ({ project, ...request }: FileRequest) =>
    binding(this.env, project === undefined ? original : this.project(project).id).stream(request);
  protected override async tree(action: TreeAction) {
    return binding(this.env).paired(action);
  }
}

// SQLite holds the live revision and unarchived bytes. The same object
// orders head changes from devices, Pi tools and Computers. R2 follows.
// An in-flight operation can be interrupted and must be retried unchanged.
export class Tree extends DurableObject<Live> implements Copies, Store, PackedStore {
  private uploads = new Uploads(this.ctx.storage.sql);
  fenceUpload(owner: string, through: number) {
    this.uploads.fence(owner, through);
  }
  stageUpload(lease: Lease, size: number, body: ReadableStream<Uint8Array>) {
    if (
      this.env.COMPUTE_MCP !== "enabled" ||
      lease.project !== this.tree ||
      !this.ctx.id.equals(this.env.TREES.idFromName(lease.project))
    )
      throw Error("Unrecognized destination");
    return this.uploads.stage(
      lease,
      size,
      body,
      () => (this.opened ? Promise.resolve(this.opened) : this.order(false, async (repo) => repo)),
      (ack) => dispatcher(this.env).acknowledgeUpload(ack),
    );
  }
  private control?: Git;
  private gitControl() {
    const project = projectId.parse(this.tree);
    return (this.control ??= new Git(this.ctx.storage, this, project, this.env.MODEL_SEAL));
  }
  projectGit(action: GitAction) {
    return this.gitControl().person(action);
  }
  ownerGit(method: string, data: unknown) {
    return this.gitControl().owner(method, data);
  }
  private tail: Promise<void> = Promise.resolve();
  private pages = [Promise.resolve(), Promise.resolve()];
  private lane = 0;
  private opened?: PrivateRepository;
  private history?: TreeArchive;
  private savedName?: string;
  private streams = 0;
  private get tree() {
    if (this.ctx.id.equals(this.env.TREES.idFromName(original))) return original;
    return projectId.parse(this.ctx.id.name ?? this.savedName);
  }
  private async open() {
    const tree = this.tree;
    if (this.opened) return this.opened;
    const anchor = await this.ctx.storage.get<PrivateBase>("last-confirmed");
    // Alarm delivery after eviction need not carry the idFromName hint.
    const saved = await this.ctx.storage.get<string>("tree-name");
    if (saved && saved !== tree) throw Error("Working Tree changed");
    if (!saved) await this.ctx.storage.put("tree-name", tree);
    const history = await TreeArchive.open(
      this.ctx.storage,
      projectBucket(this.env.BUCKET, tree),
      tree,
      anchor,
    );
    const repo = privateRepository({
      bucket: history.hot.bucket,
      ...treeOptions(tree),
    });
    // Check the pre-existing high-water mark during adoption as well as
    // each restart. Never substitute an older R2 head for queued edits.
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
    this.history = history;
    this.opened = repo;
    return repo;
  }
  private order<T>(write: boolean, fn: (repo: PrivateRepository) => Promise<T>) {
    const task = this.tail.then(async () => {
      if (!configured(this.env) || !this.ctx.id.equals(this.env.TREES.idFromName(this.tree)))
        throw Error("Unknown Working Tree");
      const repo = await this.open();
      const result = await fn(repo);
      if (write) await this.ctx.storage.put("last-confirmed", await repo.head());
      return result;
    });
    this.tail = task.then(
      () => {},
      () => {},
    );
    return task;
  }
  // Only open waits behind a foreground writer. Never queue a device
  // read, commit or Computer launch behind an R2 upload.
  private async background() {
    return this.history ?? this.order(false, async () => this.history!);
  }
  async archiveStatus() {
    return (await this.background()).status();
  }
  async flushArchive(through?: Base) {
    return (await this.background()).step(through as PrivateBase | undefined);
  }
  async requireArchive() {
    return (await this.background()).ready();
  }
  async alarm() {
    if (!this.ctx.id.name) this.savedName = await this.ctx.storage.get<string>("tree-name");
    await (await this.background()).alarm();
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
      return status(action === "verify" ? await repo.verify() : await repo.head(), this.tree);
    });
  }
  async mcp(who: FileIdentity, raw: FileAction): Promise<Record<string, unknown>> {
    if (this.env.COMPUTE_MCP !== "enabled" || who.tree !== this.tree) throw Error("Unknown route");
    const input = parseFile(raw);
    const scope = async (status = false) => {
      const { grant, publications } = await compute(this.env)!.fileScope(who, status);
      if (!permitted(grant, input)) throw Error("Forbidden");
      return { grant, publications };
    };
    const result = await this.order(mutation(input) && publishing(input), async (repo) => {
      const { grant, publications } = await scope(input.kind === "tree");
      return serveFiles(
        repo,
        database(this.ctx.storage),
        grant,
        input,
        async () => {
          await scope();
        },
        publications,
      );
    });
    // A grant can be narrowed/revoked while a read or upload is in flight.
    await scope();
    if (result.kind === "tree") result.archive = this.history!.status();
    return result;
  }

  paired(action: TreeAction) {
    return this.order(action.kind !== "list" && action.kind !== "read", (repo) =>
      pairedFiles(new TreeClient(this.tree, repo.request), action, (input) => repo.browseAt(input)),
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
  // Only independent packs can use a second lane. Calls use an exact retained
  // base and only write immutable objects. Release the head queue after
  // opening the repository so devices can read and save during a transfer.
  // Only commit can advance the head and it must still match the base.
  private page<T>(fn: (repo: PrivateRepository) => Promise<T>, parallel = false) {
    const lane = parallel ? this.lane++ % 2 : 0;
    const task = this.pages[lane].then(async () => {
      const repo = await this.order(false, async (repo) => repo);
      return fn(repo);
    });
    this.pages[lane] = task.then(
      () => {},
      () => {},
    );
    return task;
  }
  // Only internal bindings and the authenticated owner may access the
  // transfer surface. The Thread and device APIs never accept staged data.
  browsePage(input: Parameters<ProjectStore["browsePage"]>[0]) {
    return this.page((repo) => repo.browsePage({ ...input, base: input.base as PrivateBase, limit: 512 }));
  }
  attachmentDelta(from: string, to: string) {
    return this.page(async (repo) => {
      const { node, revision } = await repo.request({
        kind: "stat",
        tree: this.tree,
        revision: to as PrivateBase["revisionId"],
        path: "",
      });
      if (node.kind !== "directory" || revision !== to) throw Error("Invalid Working Tree root");
      return attachmentDelta(from, to, node.id, (id, path, offset) =>
        repo.browseAt({ revision: id as PrivateBase["revisionId"], path, offset, limit: 512 }),
      );
    });
  }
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
  stagePack(input: Parameters<PackedStore["stagePack"]>[0]) {
    return this.page((repo) => repo.stagePack({ ...input, base: input.base as PrivateBase }), true);
  }
  probePack(input: Parameters<PackedStore["probePack"]>[0]) {
    return this.page((repo) => repo.probePack({ ...input, base: input.base as PrivateBase }));
  }
  sealPacks(input: Parameters<PackedStore["sealPacks"]>[0]) {
    return this.page((repo) => repo.sealPacks({ ...input, base: input.base as PrivateBase }));
  }
  readPack(input: Parameters<PackedStore["readPack"]>[0]) {
    return this.page((repo) => repo.readPack({ ...input, base: input.base as PrivateBase }), true);
  }
  commit(input: Pending, who?: Permit) {
    return this.order(true, async (repo) => {
      // Access may change while the write waits in the Tree's publication queue.
      if (who && !(await compute(this.env)!.canPublish(who))) throw Error("Forbidden");
      return repo.commit({ ...input, base: input.base as PrivateBase });
    });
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

export class Authority extends Plain {
  protected override async placement(id: string, child: boolean, project?: CloudProject): Promise<Placement> {
    const plain = await super.placement(id, child);
    const env = this.env;
    if (child || !configured(env)) return plain;
    const tree = project?.id ?? original;
    const label = project?.name ?? "Working Tree";
    const direct = filesOnly("files", tree, label);
    const managed = !!compute(env);
    const initial = { id: tree, name: label, createdAt: project?.createdAt ?? 0 };
    let offered = new Map([[tree, initial]]);
    let hosts: Awaited<ReturnType<Compute["registered"]>> = [];
    const refreshResources = async () => {
      const known = await dispatcher(env).treeOffers(id);
      offered = new Map([[tree, initial], ...known.map((p) => [p.id, p] as const)]);
      if (!managed) return;
      try {
        hosts = await compute(env)!.registered();
      } catch {
        hosts = [];
      }
    };
    await refreshResources();
    // The lazy Linux placement does not touch a Sprite for chat or file
    // tools. An explicit Files only selection still denies shell launches.
    const defaults = selection(direct);
    return {
      grant: plain.grant,
      resources: defaults,
      services(sql) {
        const views = new Map<string, WorkingTree>();
        const grant = (key: string) => {
          if (!offered.has(key) || !configured(env)) return;
          let files = views.get(key);
          if (!files) {
            const client = threadClient(
              key,
              (write) => dispatcher(env).materialized(id, key, write),
              async (input) => {
                const response = await binding(env, key).scoped(input);
                if ("error" in response) throw new TreeError(response.error!);
                return response.value;
              },
            );
            files = new WorkingTree(client, {
              exec: sql,
              prepare: (q) => ({ get: (...args) => sql(q, ...args)[0], run: (...args) => sql(q, ...args) }),
            });
            views.set(key, files);
          }
          return {
            id: key === original ? "personal-files-v1" : "project-files:" + key,
            files,
            writable: true,
          };
        };
        return {
          defaults,
          refreshResources,
          resources: (selected, focus) => {
            return resourcePage(offered, tree, selected, focus, ({ id: key, name }) => {
              const files = filesOnly("files", key, name);
              const list = managed
                ? [
                    files,
                    ...linux(key, name, "fly-sprite").offer.options.filter((o) => o.computer),
                    ...permanentOptions(key, name, hosts, false),
                  ]
                : [files];
              return key === tree ? list : list.map((o) => ({ ...o, id: key + "/" + o.id }));
            });
          },
          ...(managed
            ? {
                processes: {
                  named: true,
                  ...processTools(
                    {
                      person: async () => {
                        throw Error("Owner required");
                      },
                      agent: async (thread, request) => {
                        const requested =
                          request.kind === "preview"
                            ? request.request.tree
                            : request.operation.target.process?.tree;
                        const scope = requested ? offered.get(requested) : initial;
                        if (request.kind === "preview" && requested && !scope)
                          throw Error("Tree unavailable");
                        return finishAttachment<Preview | Receipt>(() =>
                          compute(env)!.agent(thread, request, scope ?? initial),
                        );
                      },
                    },
                    id,
                  ),
                },
              }
            : {}),
          session: () => null,
          files: nativeFiles(grant),
        };
      },
    };
  }
}
