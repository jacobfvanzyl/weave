import { DurableObject } from "cloudflare:workers";
import { z } from "zod";
import { openDirectory, type Parent } from "../native/directory.ts";
import type {
  Cursor,
  CloudProject,
  DirectoryReply,
  ProcessResult,
  DirectoryRequest,
  ProcessAction,
  TreeAction,
  TreeResult,
} from "../../protocol/thread/v2.ts";
import type { Atomic, OverviewUpdate, Sql } from "../native/types.ts";
import type { Allow } from "../native/templates.ts";
import { Devices } from "./devices.ts";
import { isProjectPost, projectRequest, projectRoute, type ProjectStore } from "./project-files.ts";
import { download, downloadRoute } from "./download.ts";
import type { OpenFile } from "./file-stream.ts";
import { api, carry, route, Refusal, Transport, type Delivery } from "./transport.ts";
import type { CloudThread } from "./authority.ts";
import { blocked, planHost, type ModelGrant } from "./model.ts";
import { treeAction } from "./tree-action.ts";
import { schedules } from "./schedules.ts";

export type Env = {
  DISPATCHERS: DurableObjectNamespace<CloudDispatcher>;
  THREADS: DurableObjectNamespace<CloudThread>;
  MODEL?: DurableObjectNamespace<ModelGrant>;
  MODEL_SEAL?: string;
  CHATGPT_INFERENCE?: string;
  COMPUTE_MCP?: string;
  OWNER_KEY: string;
  PUBLIC_URL: string;
};

const resolve = z.strictObject({
  threadId: z.string().regex(/^wt-d_[\w-]{20}$/),
  hostId: z.string().optional(),
});
const version = (threadId: string) => ({ threadId, hostId: route(threadId), runtimeVersion: 2 });
const unsupported = () => new Refusal(-32601, "Method not found");

export const dispatcher = (env: Env) => env.DISPATCHERS.getByName("personal");

// Both the operator and the devices have exactly one entry point. Neither
// a URL component nor a bearer token is a Thread or an object selector.
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const refuse = () => new Response(null, { status: 404 });
    if (
      !env.PUBLIC_URL ||
      url.origin !== env.PUBLIC_URL ||
      url.search ||
      url.hash ||
      (url.protocol !== "https:" && url.hostname !== "127.0.0.1")
    )
      return refuse();
    const origin = request.headers.get("origin");
    if (url.pathname === projectRoute)
      return isProjectPost(request) ? dispatcher(env).fetch(request) : refuse();
    if (url.pathname === downloadRoute) {
      if (
        request.method !== "GET" ||
        request.body !== null ||
        origin !== null ||
        request.headers.has("Upgrade") ||
        !request.headers.get("Authorization")?.startsWith("WeaveFile ")
      )
        return refuse();
      return dispatcher(env).fetch(request);
    }
    if (url.pathname === "/" && request.method === "GET") {
      const protocol = request.headers.get("Sec-WebSocket-Protocol");
      if (origin !== null && origin !== "capacitor://localhost") return refuse();
      if (
        request.headers.get("Upgrade")?.toLowerCase() !== "websocket" ||
        (protocol !== api && protocol !== carry)
      )
        return refuse();
      return dispatcher(env).fetch(request);
    }
    const operator = /^\/owner\/([a-z]+\/[a-z-]+)$/.exec(url.pathname);
    if (
      !operator ||
      origin !== null ||
      request.method !== "POST" ||
      !env.OWNER_KEY ||
      !/^[\w-]{43}$/.test(env.OWNER_KEY)
    )
      return refuse();
    const raw = new TextEncoder();
    const provided = raw.encode(request.headers.get("Authorization") ?? "");
    const expected = raw.encode("Bearer " + env.OWNER_KEY);
    if (provided.length !== expected.length || !crypto.subtle.timingSafeEqual(provided, expected))
      return refuse();
    const n = Number(request.headers.get("Content-Length"));
    // Only a verified owner may send one encoded import page. Leave all
    // other control-plane requests on their original small envelope.
    const max =
      operator[1] === "tree/import"
        ? 6 * 1024 * 1024
        : operator[1] === "compute/rescue-page"
          ? 128 * 1024
          : 16_384;
    if (
      !Number.isSafeInteger(n) ||
      n < 1 ||
      n > max ||
      request.headers.get("Content-Type") !== "application/json"
    )
      return refuse();
    try {
      const params = await request.json();
      if (env.MODEL && operator[1].startsWith("model/"))
        return await env.MODEL.getByName(planHost).operator(operator[1], params);
      return await dispatcher(env).operator(operator[1], params);
    } catch {
      return new Response(null, { status: 400 });
    }
  },
} satisfies ExportedHandler<Env>;

export abstract class CloudDispatcher extends DurableObject<Env> {
  protected sql: Sql;
  protected atomic: Atomic;
  protected catalog: ReturnType<typeof openDirectory>;
  private transport: Transport;
  private devices: Devices;
  protected openFile?: OpenFile;
  protected projectStore?(id: string): ProjectStore;
  // Internal RPC from a private Tree, never a client operation.
  acknowledgeUpload(_ack: import("./upload-lease.ts").UploadAck): boolean {
    return false;
  }
  private triggers: ReturnType<typeof schedules>;
  private alarmWork: Promise<void> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    if (!ctx.id.equals(env.DISPATCHERS.idFromName("personal"))) throw Error("Unknown Dispatcher");
    this.sql = (q, ...args) => ctx.storage.sql.exec(q, ...args).toArray();
    this.atomic = (fn) => ctx.storage.transactionSync(fn);
    this.triggers = schedules(
      this.sql,
      this.atomic,
      (id) => env.THREADS.getByName(id).position(),
      (job) => env.THREADS.getByName(job.thread).trigger(job),
    );
    const devices = new Devices(this.sql, this.atomic);
    this.devices = devices;
    this.catalog = openDirectory(
      this.sql,
      this.atomic,
      (id) => env.THREADS.idFromName(id).toString(),
      (definition) => this.accepts(definition),
      (definition) => (this.acceptsPersonal ?? this.accepts)(definition),
    );
    const ws = env.PUBLIC_URL.replace(/^http/, "ws");
    this.transport = new Transport(
      ctx,
      devices,
      {
        features: () => [
          "carry",
          "projects",
          "nativeThreadsV2",
          "nativeDirectoryV1",
          ...this.features(),
          ...(this.hasTree() && this.openFile ? ["workingTreeDownloadV1"] : []),
        ],
        owns: (id) => this.catalog.owns(id),
        request: (method, params) => this.request(method, params),
        owner: (method, params) => this.owner(method, params),
        directory: (input) => this.directory(input),
        thread: (id, state, frame) => env.THREADS.getByName(id).receive(state, frame),
        changed: () => this.arm(),
      },
      ws,
    );
  }

  protected abstract accepts: Allow;
  protected acceptsPersonal?: Allow;
  protected features(): string[] {
    return ["nativeTriggersV1"];
  }
  protected async owner(method: string, params: unknown): Promise<unknown> {
    if (method !== "triggers/deliver") throw unsupported();
    const receipt = this.triggers.trigger(params);
    await this.arm();
    return receipt;
  }
  protected async process(_action: ProcessAction): Promise<ProcessResult> {
    throw unsupported();
  }
  protected hasProcesses() {
    return false;
  }
  protected hasTree() {
    return false;
  }
  protected async tree(_action: TreeAction): Promise<TreeResult> {
    throw unsupported();
  }
  protected async directory(input: unknown): Promise<DirectoryReply> {
    const request = input as DirectoryRequest;
    if (request.kind === "tree" && this.hasTree()) {
      const action = Object.keys(request).length === 2 ? treeAction(request.action) : undefined;
      if (!action) return { kind: "tree", result: { kind: "refused", reason: "invalid" } };
      try {
        return { kind: "tree", result: await this.tree(action) };
      } catch {
        return { kind: "tree", result: { kind: "refused", reason: "unavailable" } };
      }
    }
    if (request.kind === "turnIntoBot")
      return this.catalog.promote(request, (id) => this.env.THREADS.getByName(id).promotionPoint());
    if (request.kind === "process" && this.hasProcesses() && Object.keys(request).length === 2) {
      try {
        return { kind: "process", result: await this.process(request.action) };
      } catch {
        return { kind: "error", message: "Process request unavailable" };
      }
    }
    const reply = this.catalog.handle(request, this.hasProcesses());
    if (reply.kind === "features") {
      if (this.hasTree()) reply.features.push("workingTreeV1");
      if (this.hasTree() && this.openFile) reply.features.push("workingTreeDownloadV1");
      if (this.env.MODEL && (await blocked(this.env))) reply.features.push("inferenceBlocked");
    }
    return reply;
  }

  protected request(method: string, params: unknown): unknown {
    if (method.startsWith("schedules/") || method === "occurrences/list") {
      const result = this.triggers.request(method, params);
      if (method.endsWith("/list")) return result;
      return this.arm().then(() => result);
    }
    switch (method) {
      case "hosts/list":
        return { hosts: [] };
      case "threads/resolve": {
        const { threadId, hostId } = resolve.parse(params);
        if (!this.catalog.owns(threadId) || (hostId && hostId !== route(threadId)))
          throw new Refusal(-32063, "Unknown Thread");
        return version(threadId);
      }
      case "threads/placements":
        return { destinations: [], threads: [] };
      case "projects/list":
        return { projects: this.projects() };
      case "projects/get": {
        const { project } = z.strictObject({ project: z.string() }).parse(params);
        const match = this.projects().find(
          (p) => p.id === project || p.name.toLowerCase() === project.toLowerCase(),
        );
        if (!match) throw new Refusal(-32602, "Unknown Project");
        return { project: match };
      }
      default:
        throw unsupported();
    }
  }
  // Only a configured Project catalog can advertise real Projects.
  protected projects(): Array<{
    id: string;
    name: string;
    kind: string;
    locations: never[];
    createdAt: number;
    updatedAt: number;
  }> {
    return [];
  }

  // Private RPC, reachable via the Worker's bindings only. No operation
  // below accepts a device's claim that it is a trusted Thread authority.
  protected project(_id: string): CloudProject {
    throw unsupported();
  }
  protected threadProject(id: string): CloudProject {
    return this.project(id);
  }
  // Private RPCs for the authority. No caller-supplied folder or Project
  // can select the destination of a pending operation.
  treeOffers(_thread: string): CloudProject[] {
    return [];
  }
  async materialized(_thread: string, _tree: string, _write: boolean): Promise<boolean> {
    throw unsupported();
  }
  lookup(object: string) {
    const row = this.catalog.lookup(object);
    if (!row || row.generation.startsWith("app/")) throw Error("Unknown Thread");
    const heads = this.transport.subscribers(row.id).flatMap((s) => (s.head ? [s.head] : []));
    return {
      row,
      project: row.projectId ? this.threadProject(row.projectId) : undefined,
      after: heads.sort((a, b) => a.entryId - b.entryId)[0],
    };
  }
  report(id: string, head: Cursor, summary: OverviewUpdate, _tree?: string | null) {
    this.catalog.report(id, head, summary);
  }
  standing(id: string, turn: string) {
    return this.catalog.standing(id, turn);
  }
  list(parent?: Parent) {
    return this.catalog.list(parent);
  }
  create(key: string, parent?: Parent, template?: string) {
    return this.catalog.create(key, parent, template);
  }
  template(id: string, personal = false) {
    return personal ? this.catalog.resolvePersonal(id) : this.catalog.resolve(id);
  }
  deliver(id: string, batch: Delivery) {
    this.transport.deliver(id, batch);
    if (!batch.target) this.triggers.observe(id, batch.frames);
  }
  disconnect(id: string) {
    this.transport.disconnect(id);
  }
  operator(method: string, params: unknown) {
    return this.transport.owner(method, params);
  }
  fetch(request: Request) {
    if (new URL(request.url).pathname === projectRoute)
      return this.projectStore
        ? projectRequest(request, this.devices, (id) => this.projectStore!(id))
        : new Response(null, { status: 404 });
    if (new URL(request.url).pathname === downloadRoute)
      return this.openFile
        ? download(request, this.devices, this.openFile)
        : new Response(null, { status: 404 });
    return this.transport.upgrade(request.headers.get("Sec-WebSocket-Protocol")!);
  }
  webSocketMessage(ws: WebSocket, data: string | ArrayBuffer) {
    return this.transport.message(ws, data);
  }
  webSocketClose(ws: WebSocket, code: number) {
    if (ws.readyState !== WebSocket.CLOSED && code !== 1006) ws.close(code === 1005 ? 1000 : code);
  }

  protected nextWake() {
    return this.triggers.deadline();
  }
  protected async wake() {
    await this.triggers.wake();
  }
  protected arm() {
    const set = async () => {
      const at = Math.min(this.transport.deadline(), this.nextWake());
      if (Number.isFinite(at)) await this.ctx.storage.setAlarm(at);
      else await this.ctx.storage.deleteAlarm();
    };
    this.alarmWork = this.alarmWork.then(set, set);
    this.ctx.waitUntil(this.alarmWork);
    return this.alarmWork;
  }
  async alarm() {
    this.transport.expire();
    await this.wake();
    await this.arm();
  }
}
