import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Frame, DirectoryRequest, DirectoryReply } from "../../protocol/thread/v2.ts";
import type { Grant, Options, View, Selection } from "../native/types.ts";
import type { Applications, Scope } from "./applications.ts";
import type { ProcessPort } from "../processes/contract.ts";
import type { Store } from "./store.ts";
import { delegation } from "../native/delegation.ts";
import { botOptions } from "../native/directory.ts";
import { control, unavailable } from "../native/children.ts";
import { processTools } from "../native/processes.ts";
import { clients } from "./clients.ts";
import { local } from "../native/local.ts";

export type RuntimeConfig = {
  store: Store;
  apps: Applications;
  grant: () => Grant;
  resources?: Selection;
  services: (id: string, scope?: Scope) => Options["services"];
  processes?: ProcessPort;
  failure: (id: string) => void;
};
type Viewer = View & { close(): void };

// The authority stays alive without a viewer. A cold start recovers every
// previously opened Pi store, including turns waiting on timers or effects.
export function runtime({ store, apps, grant, services, resources, processes, failure }: RuntimeConfig) {
  const { directory } = store;
  const instances = clients(store, apps);
  const running = new Map<string, ReturnType<typeof local>>();
  const observers = new Map<string, Set<Viewer>>();
  const path = (id: string) => join(store.path, "threads", id);
  let stopping = false;
  function get(id: string): ReturnType<typeof local> {
    if (stopping) throw Error("Stopping");
    const existing = running.get(id);
    if (existing) return existing;
    const row = directory.lookup(id);
    if (!row || !/^wt-d_[A-Za-z0-9_-]{20}$/.test(id)) throw Error("Unreserved Thread");
    const scope = apps.scope(id);
    if (row.generation.startsWith("app/") && !scope) throw Error("Missing Application");
    if (row.parent && !!apps.origin(row.parent) !== !!scope) throw Error("Invalid child scope");
    const views = new Set<Viewer>();
    observers.set(id, views);
    const instance = local(path(id), {
      threadId: id,
      grant: grant(),
      scope,
      resources,
      ...botOptions(row, (turn) => directory.standing(id, turn)),
      report: (head, summary) => directory.report(id, head, summary),
      initialTemplate: row.template,
      resolveTemplate: directory.resolve,
      related: (generation) => ({
        parent: row.parent || null,
        children: directory.list({ threadId: id, generation }),
      }),
      services: async (sql, atomic, caller) => {
        const tools = await services(id, scope)(sql, atomic, caller);
        const canDelegate = !row.parent && (!scope || scope.binding.children);
        const children = canDelegate
          ? delegation(id, {
              lookup: directory.lookup,
              list: directory.list,
              resolve: directory.resolve,
              create: (key, parent, template) =>
                scope ? apps.child(parent, key, template) : directory.create(key, parent, template),
              async control(parent, call) {
                const child = await get(call.args.threadId);
                const target = directory.lookup(call.args.threadId);
                if (
                  target?.parent !== parent.threadId ||
                  target.generation !== parent.generation ||
                  (scope && !scope.active())
                )
                  return unavailable();
                return control(child.thread, call);
              },
            })
          : undefined;
        // A generic API allowance does not grant access to personal Processes.
        const allowed = !scope || !!scope.binding.compute;
        return {
          ...tools,
          client: instances.service(id, scope),
          children,
          compute: allowed ? tools.compute : undefined,
          processes: allowed ? (processes ? processTools(processes, id) : tools.processes) : undefined,
        };
      },
      broadcast: (frame: Frame) => {
        for (const view of views)
          if (view.attached) {
            try {
              view.send(frame);
            } catch {
              view.close();
              views.delete(view);
            }
          }
      },
      background: (p) => {
        void p.catch(() => {
          if (!stopping) failure(id);
        });
      },
    });
    running.set(id, instance);
    void instance.catch(() => {
      running.delete(id);
      observers.delete(id);
    });
    return instance;
  }
  async function recover() {
    for (const id of directory.list()) if (existsSync(join(path(id), "pi.sqlite"))) await get(id);
  }
  async function receive(id: string, frame: unknown, view: Viewer) {
    const active = await get(id);
    if (!stopping) await active.thread.receive(frame, view);
  }
  function subscribe(id: string, view: Viewer, value: boolean) {
    if (value && !stopping) observers.get(id)?.add(view);
    else observers.get(id)?.delete(view);
  }
  async function request(input: DirectoryRequest): Promise<DirectoryReply> {
    if (input.kind === "turnIntoBot")
      return directory.promote(input, async (id) => (await get(id)).thread.promotionPoint());
    if (input.kind === "process") {
      try {
        if (!processes) throw Error();
        return { kind: "process", result: await processes.person(input.action) };
      } catch {
        return { kind: "error", message: "Process request failed or unavailable" };
      }
    }
    return directory.handle(input, !!processes);
  }
  async function close() {
    stopping = true;
    for (const views of observers.values()) for (const view of views) view.close();
    await Promise.all([...running.values()].map(async (v) => (await v).dispose()));
  }
  return { receive, subscribe, request, recover, close, owns: directory.owns, client: instances.request };
}
export type Platform = ReturnType<typeof runtime>;
