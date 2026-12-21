import { DurableObject } from "cloudflare:workers";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { Thread } from "../native/thread.ts";
import { control, unavailable, type ChildOperation } from "../native/children.ts";
import { delegation } from "../native/delegation.ts";
import { botOptions, type Parent, type Reservation } from "../native/directory.ts";
import type { Options } from "../native/types.ts";
import type { CloudProject, Frame } from "../../protocol/thread/v2.ts";
import { dispatcher, type Env } from "./dispatcher.ts";
import type { Connection, Delivery } from "./transport.ts";
import { submit } from "./trigger.ts";
import type { Job } from "./schedules.ts";

type Context = { thread: Thread; row: Reservation };
export type Placement = Pick<Options, "services" | "grant" | "resources">;

// Pi owns all durable conversation state. The public sockets hibernate on
// the Dispatcher. This outbox is deliberately volatile, ordered and bounded.
// Never replay an admission to repair a missing reply. Reattach by cursor.
export abstract class CloudThread extends DurableObject<Env> {
  private starting?: Promise<Context>;
  private connections = new Map<string, object>();
  private queued: Delivery[] = [];
  private sending?: Promise<void>;
  private bytes = 0;
  protected abstract placement(id: string, child: boolean, project?: CloudProject): Promise<Placement>;

  private ready() {
    return (this.starting ??= this.open().catch((error) => {
      this.starting = undefined;
      throw error;
    }));
  }

  private async open() {
    const { ctx, env } = this;
    const { row, after, project } = await dispatcher(env).lookup(ctx.id.toString());
    if (!ctx.id.equals(env.THREADS.idFromName(row.id))) throw Error("Unknown Thread");
    const store = ctx.storage;
    const prior = await store.getAlarm();
    await store.setAlarm(Math.min(prior ?? Infinity, Date.now() + 60_000));
    const deployment = await this.placement(row.id, !!row.parent, project);
    const children = row.parent
      ? undefined
      : delegation(row.id, {
          create: (key, parent, template) => dispatcher(env).create(key, parent, template),
          list: (parent) => dispatcher(env).list(parent),
          resolve: (id) => dispatcher(env).template(id),
          lookup: async (id) => (await dispatcher(env).lookup(env.THREADS.idFromName(id).toString())).row,
          control: (parent, call) => env.THREADS.getByName(call.args.threadId).controlChild(parent, call),
        });
    const thread = await Thread.open({
      resumeAfter: after,
      storage: await openDurableObjectSqliteStorage(store, { prefix: "native_pi_" }),
      placement: "worker",
      threadId: row.id,
      grant: deployment.grant,
      ...botOptions(row, (turn) => dispatcher(env).standing(row.id, turn)),
      report: (head, summary, tree) => dispatcher(env).report(row.id, head, summary, tree),
      resources: deployment.resources,
      initialTemplate: row.template,
      resolveTemplate: (id) => dispatcher(env).template(id, !row.parent),
      related: async (generation) => ({
        parent: row.parent || null,
        children: await dispatcher(env).list({ threadId: row.id, generation }),
      }),
      services: async (...args) => ({ ...(await deployment.services(...args)), children }),
      sql: (query, ...args) => store.sql.exec(query, ...args).toArray(),
      atomic: (fn) => store.transactionSync(fn),
      alarm: (at) => (at === null ? store.deleteAlarm() : store.setAlarm(at)),
      background: (work) => ctx.waitUntil(work.catch(() => ctx.abort("Thread recovery required"))),
      broadcast: (frame) => this.enqueue(row.id, undefined, frame),
    });
    return { row, thread };
  }

  private enqueue(id: string, target?: string, frame?: Frame, attached?: boolean) {
    const size = frame ? JSON.stringify(frame).length : 1;
    if ((this.bytes += size) > 8 * 1024 * 1024) throw Error("Reattach");
    const last = this.queued.at(-1);
    if (last && last.target === target && last.attached === undefined && last.frames.length < 8) {
      if (frame) last.frames.push(frame);
      last.attached = attached;
    } else {
      this.queued.push({ target, frames: frame ? [frame] : [], attached });
    }
    if (!this.sending) {
      this.sending = Promise.resolve().then(async () => {
        try {
          while (this.queued.length) {
            const batch = this.queued.shift()!;
            await dispatcher(this.env).deliver(id, batch);
          }
        } catch (error) {
          this.queued = [];
          await dispatcher(this.env).disconnect(id);
          throw error;
        } finally {
          this.sending = undefined;
          this.bytes = 0;
        }
      });
      this.ctx.waitUntil(this.sending.catch(() => undefined));
    }
  }

  async fileTarget() {
    const { row, thread } = await this.ready();
    if (row.parent || row.generation.startsWith("app/")) throw Error("Not a personal Thread");
    return thread.fileTarget();
  }
  async receive(state: Connection, frame: unknown) {
    const { row, thread } = await this.ready();
    // Uploads live only on the originating authenticated connection.
    const connection = this.connections.get(state.id) ?? {};
    this.connections.delete(state.id);
    if (this.connections.size >= 64) this.connections.delete(this.connections.keys().next().value!);
    this.connections.set(state.id, connection);
    await thread.receive(frame, {
      connection,
      owner: true,
      get attached() {
        return state.attached;
      },
      attach: (value) => {
        state.attached = value;
        this.enqueue(row.id, state.id, undefined, value);
      },
      send: (frame) => this.enqueue(row.id, state.id, frame),
    });
    await this.sending;
  }

  async alarm() {
    await (await this.ready()).thread.wake();
  }

  async position() {
    return (await this.ready()).thread.position();
  }
  async promotionPoint() {
    return (await this.ready()).thread.promotionPoint();
  }
  async trigger(job: Required<Job>) {
    const { row, thread } = await this.ready();
    if (row.id !== job.thread) throw Error("Wrong Thread");
    return submit(thread, job);
  }

  async controlChild(parent: Parent, call: ChildOperation) {
    const { row, thread } = await this.ready();
    if (
      row.parent !== parent.threadId ||
      row.generation !== parent.generation ||
      call.args.threadId !== row.id
    )
      return unavailable();
    return control(thread, call);
  }
}
