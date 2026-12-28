import { once } from "node:events";
import { chmodSync, lstatSync, unlinkSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { z } from "zod";
import { fingerprint } from "../../compute/canonical.ts";
import type { Frame } from "../../protocol/thread/v2.ts";
import type { Inference, View } from "../native/types.ts";
import { local } from "../native/local.ts";
import { platformStore } from "../platform/store.ts";
import { privateDatabase } from "../platform/subscription.ts";
import type { account } from "./account.ts";
import { attachments } from "./attachments.ts";
import { effort, options, benchmark, ownerFrameSize } from "./settings.ts";
import { capture, instructions, project, select, tools, workspace } from "./workspace.ts";
import { endpoint, read, write, type Request } from "./wire.ts";

type Access = Pick<ReturnType<typeof account>, "grant" | "status">;
// Old records store the original numeric grant. Read it only to verify
// the Pi binding on upgrade. Personal creation no longer takes limits.
const config = z.union([
  z.strictObject({ project, options, benchmark: benchmark.optional() }),
  z.strictObject({ project, limits: options.extend(benchmark.shape) }),
]);
const creation = z.strictObject({
  kind: z.literal("create"),
  key: z.string().min(1).max(256),
  path: z.string(),
  config: options,
  benchmark: benchmark.optional(),
  readOnly: z.boolean(),
  review: z.boolean().optional(),
});
const threadId = z.string().regex(/^wt-d_[A-Za-z0-9_-]{20}$/);
type Instance = {
  selected?: Inference;
  viewers: Set<View>;
  active: ReturnType<typeof local>;
  output(key: string, page: number): ReturnType<typeof capture>;
};

// The existing native directory owns creation keys, immutable project links
// and the disposable activity index. Only Pi owns conversations and work.
function supervisor(path: string, access: Access) {
  const store = platformStore(path, () => false, Infinity);
  const { directory, sql } = store;
  const shutdown = new AbortController();
  const instances = new Map<string, Instance>();
  const unhealthy = new Set<string>();
  // A stable installation identity for pinned routes and computer-local drafts.
  // Neither changing transports nor signing in again changes this directory.
  sql(
    "CREATE TABLE IF NOT EXISTS agent_installation(id INTEGER PRIMARY KEY CHECK(id=1), owner TEXT NOT NULL)",
  );
  sql("INSERT OR IGNORE INTO agent_installation VALUES(1,?)", crypto.randomUUID());
  const owner = String(sql("SELECT owner FROM agent_installation")[0].owner);
  sql(`CREATE TABLE IF NOT EXISTS agent_bindings(
    id TEXT PRIMARY KEY REFERENCES threads(id), config TEXT NOT NULL)`);
  function binding(id: string) {
    const [row] = sql("SELECT config FROM agent_bindings WHERE id=?", threadId.parse(id));
    if (!row) throw Error("Unknown Thread");
    const saved = config.parse(JSON.parse(String(row.config)));
    return "limits" in saved
      ? {
          project: saved.project,
          options: { effort: saved.limits.effort },
          legacy: saved.limits,
          benchmark: undefined,
        }
      : { ...saved, legacy: undefined };
  }
  function get(id: string, initial?: string) {
    const found = instances.get(id);
    if (found) return found;
    const { project: p, options, benchmark, legacy } = binding(id);
    const grant = access.grant(options, benchmark, legacy);
    const { model, requests, tokens } = grant.settings;
    const viewers = new Set<View>();
    let output: Instance["output"] = () => {
      throw Error("Thread unavailable");
    };
    const active = local(join(path, "threads", id), {
      threadId: id,
      grant,
      initialTemplate: {
        id: "coding@1",
        definition: {
          instructions: "",
          ...model,
          requests,
          tokens,
          tools: [...tools(p), "weave_ask"],
          compute: null,
          environment: null,
        },
      },
      standing: () => initial ?? instructions(p, benchmark),
      services: (sql) => {
        output = (key, page) => capture(sql, key, page);
        return workspace(p, sql, shutdown.signal).then((services) => ({
          ...services,
          attachments: attachments(join(path, "threads", id, "objects")),
        }));
      },
      report: (head, value) => directory.report(id, head, value),
      broadcast: (frame: Frame) => {
        for (const view of viewers) if (view.attached) view.send(frame);
      },
      background: (work) => {
        void work.catch(() => {
          if (!shutdown.signal.aborted) {
            unhealthy.add(id);
            console.error("Background operation failed in Thread", id);
          }
        });
      },
    }).then(async (opened) => {
      if (!grant.choices) return opened;
      try {
        const { inference } = await opened.thread.usage();
        instance.selected = inference?.next ?? inference?.current;
        return opened;
      } catch (error) {
        await opened.dispose();
        throw error;
      }
    });
    const instance: Instance = { active, viewers, output: (key, page) => output(key, page) };
    instances.set(id, instance);
    void active.catch(() => {
      unhealthy.add(id);
      instances.delete(id);
    });
    return instance;
  }
  async function create(value: unknown) {
    const request = creation.parse(value);
    const p = select(request.path, path, request.readOnly);
    if (!p.readOnly && !request.review) p.yolo = true;
    const settings = {
      project: p,
      options: request.config,
      ...(request.benchmark && { benchmark: request.benchmark }),
    };
    const key = await fingerprint(settings);
    const prompt = await instructions(p, request.benchmark);
    const id = store.atomic(() => {
      const id = directory.reserveTree(request.key, key);
      sql("INSERT OR IGNORE INTO agent_bindings VALUES(?,?)", id, JSON.stringify(settings));
      return id;
    });
    await get(id, prompt).active;
    return id;
  }
  function list() {
    return directory
      .list()
      .reverse()
      .map((id) => {
        const { project, options, benchmark } = binding(id);
        const [row] = sql("SELECT updated,summary FROM thread_overview WHERE id=?", id);
        const summary = row?.summary && JSON.parse(String(row.summary));
        return {
          id,
          path: join(project.root, project.focus),
          readOnly: project.readOnly,
          yolo: !project.readOnly && project.yolo === true,
          ...options,
          ...benchmark,
          ...instances.get(id)?.selected,
          updated: Number(row?.updated),
          title: summary?.title ?? null,
          activity: unhealthy.has(id) ? "unavailable" : (summary?.activity ?? "idle"),
        };
      });
  }
  async function connection(socket: Socket) {
    let current: Instance | undefined;
    let id: string | undefined;
    const lifetime = new AbortController();
    const view: View = {
      signal: lifetime.signal,
      owner: true,
      attach(value) {
        this.attached = value && !socket.destroyed;
        if (this.attached) current?.viewers.add(this);
        else current?.viewers.delete(this);
      },
      send(frame) {
        write(socket, { frame });
      },
    };
    socket.once("close", () => {
      lifetime.abort();
      view.attach(false);
    });
    async function handle(request: Request) {
      switch (request.kind) {
        case "status":
          return { ...access.status(), owner, threads: directory.list().length, unhealthy: [...unhealthy] };
        case "list":
          return list();
        case "create":
          return create(request);
        case "frame": {
          const { frame } = request;
          if (
            frame.body.kind !== "attach" &&
            frame.body.kind !== "command" &&
            !(
              frame.body.kind === "resource" &&
              (frame.body.action.kind === "upload" || frame.body.action.kind === "attachment")
            )
          )
            throw Error();
          if (id && frame.threadId !== id) throw Error();
          current ??= get(threadId.parse(frame.threadId));
          id = frame.threadId;
          const { thread } = await current.active;
          if (!shutdown.signal.aborted) await thread.receive(frame, view, request.queuedOnly === true);
          return null;
        }
        case "review":
        case "modelOptions":
        case "chooseModel":
        case "receipt":
        case "inspect":
        case "usage": {
          if (!current || !view.attached) throw Error();
          const { thread } = await current.active;
          if (request.kind === "modelOptions") return thread.modelOptions();
          if (request.kind === "chooseModel") {
            const prefs = await thread.chooseModel(
              z.uuid().parse(request.generation),
              z.int().nonnegative().parse(request.revision),
              z.strictObject({ model: z.string().min(1).max(128), effort }).parse(request.choice),
            );
            current.selected = prefs.next ?? prefs.current;
            return prefs;
          }
          if (request.kind === "usage") return thread.usage();
          if (request.kind === "review") return (await thread.reviewOperation(request.requestId)) ?? null;
          if (request.kind === "receipt")
            return thread.receipt(
              z.uuid().parse(request.generation),
              z.string().min(1).max(256).parse(request.key),
              z
                .string()
                .regex(/^[a-f0-9]{64}$/)
                .parse(request.hash),
            );
          const cursor = z
            .strictObject({ generation: z.uuid(), entryId: z.int().positive() })
            .parse(request.cursor);
          const detail = await thread.inspectOperation(cursor);
          if (!detail || detail.kind === "edit") return detail;
          const page = z
            .int()
            .nonnegative()
            .parse(request.page ?? 0);
          const { body, pages, receipt } = current.output(cursor.generation + "/" + detail.callId, page);
          if (page && !body) return null;
          if (detail.kind === "pagedEdit") {
            if (!body || receipt?.pagedEdit !== detail.path) return null;
            const { before, after } = JSON.parse(body);
            return {
              kind: "edit",
              path: detail.path,
              before,
              after,
              page,
              pages,
              firstChange: receipt.firstChange,
            };
          }
          const { callId, ...shell } = detail;
          if (pages <= 1 && receipt && receipt.state !== "unknown") return { ...shell, output: receipt.text };
          const output = page
            ? body
            : receipt?.state === "unknown" && body
              ? receipt.text + "\n" + body
              : (receipt?.text ?? body);
          return { ...shell, output, page, pages };
        }
        default:
          throw Error();
      }
    }
    for await (const { seq, request } of read(socket, ownerFrameSize + 1024)) {
      if (shutdown.signal.aborted || !Number.isSafeInteger(seq)) break;
      try {
        write(socket, { seq, value: await handle(request) });
      } catch {
        const error =
          request?.kind === "create"
            ? "Cannot open project. Check repository ownership, sandbox support, grant settings and creation key."
            : "Invalid request or unavailable Thread";
        write(socket, { seq, error });
      }
    }
  }
  return {
    connection,
    async recover() {
      for (const id of directory.list()) {
        try {
          await get(id).active;
        } catch {
          unhealthy.add(id);
        }
      }
    },
    async close() {
      shutdown.abort();
      const results = await Promise.allSettled(
        [...instances.values()].map(async ({ active }) => (await active).dispose()),
      );
      store.close();
      if (results.some((r) => r.status === "rejected")) throw Error("Thread shutdown failed");
    },
  };
}

export async function serve(path: string, access: Access) {
  const lock = privateDatabase(path, "supervisor.sqlite");
  let service: ReturnType<typeof supervisor> | undefined;
  const sockets = new Set<Socket>();
  const inflight = new Set<Promise<void>>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    const work = service!.connection(socket).catch(() => {
      socket.destroy();
    });
    inflight.add(work);
    void work.finally(() => inflight.delete(work));
  });
  async function close() {
    if (server.listening) server.close();
    for (const s of sockets) s.destroy();
    await Promise.all(inflight);
    try {
      await service?.close();
    } finally {
      lock.close();
    }
  }
  try {
    lock.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE");
    const file = endpoint(path);
    const existing = lstatSync(file, { throwIfNoEntry: false });
    if (existing) {
      if (!existing.isSocket() || existing.uid !== process.getuid?.()) throw Error("Unexpected service path");
      unlinkSync(file);
    }
    service = supervisor(path, access);
    await service.recover();
    server.listen(file);
    await once(server, "listening");
    chmodSync(file, 0o600);
    return close;
  } catch (e) {
    await close();
    throw e;
  }
}
