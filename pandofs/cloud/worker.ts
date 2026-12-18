// Optional local-only Worker bundle. No private package in the public build.
import { DurableObject } from "cloudflare:workers";
import { TreeClient, TreeError, type TreeRequest } from "@pandofs/contracts/sdk";
import { nativeFiles } from "../files.ts";
import { WorkingTree } from "../working-tree.ts";
import { Authority as Plain, Dispatcher as Basic } from "../../durable/cloud/entry.ts";
import { processTools } from "../../durable/native/processes.ts";
import { budgetReport, limits, type BudgetEnv } from "../../durable/cloud/budget.ts";
import { fleet, offer } from "../../durable/cloud/computer.ts";
import type { AgentRequest } from "../../durable/processes/contract.ts";
import type { ProcessAction, TreeAction } from "../../protocol/thread/v2.ts";
import type { Env } from "../../durable/cloud/dispatcher.ts";
import {
  profile,
  sample,
  development,
  type Base,
  type Publication,
  type Copies,
} from "../../durable/cloud/checkout.ts";
import { filesOnly, selection } from "../../durable/native/selection.ts";
import type { Sql } from "../../durable/native/types.ts";
import type { Placement } from "../../durable/cloud/authority.ts";
import { pairedFiles } from "./paired.ts";
import { service } from "./service.ts";
import { repository } from "./repository.ts";

export { default, ModelGrant } from "../../durable/cloud/entry.ts";

type Stage = Env &
  BudgetEnv & {
    BUCKET: R2Bucket;
    TREES: DurableObjectNamespace<Tree>;
    PANDOFS_PROFILE: string;
    COMPUTE?: DurableObjectNamespace<Compute>;
    SPRITES_TEST_PORT?: string;
    SPRITES_TEST_TOKEN?: string;
    SPRITES_TEST_LIMIT_TOKEN?: string;
  };

function valid(env: Partial<Stage>): env is Stage {
  return !!env.TREES && !!env.BUCKET && development(env.PUBLIC_URL ?? "", env.PANDOFS_PROFILE);
}

function computer(env: Partial<Stage>) {
  if (
    !valid(env) ||
    !limits(env) ||
    !env.SPRITES_TEST_TOKEN ||
    !env.SPRITES_TEST_LIMIT_TOKEN ||
    env.SPRITES_TEST_TOKEN === env.SPRITES_TEST_LIMIT_TOKEN ||
    !/^[1-9]\d{0,4}$/.test(env.SPRITES_TEST_PORT ?? "") ||
    Number(env.SPRITES_TEST_PORT) > 65535
  )
    return;
  return env.COMPUTE?.getByName("pilot");
}

export class Dispatcher extends Basic {
  protected override async owner(method: string, params: unknown): Promise<unknown> {
    if (method === "compute/budget") {
      const port = computer(this.env);
      if (!port) throw Error("Computer unavailable");
      return port.budget();
    }
    return super.owner(method, params);
  }
  protected override hasTree() {
    return valid(this.env);
  }
  protected override async tree(action: TreeAction) {
    if (!valid(this.env)) throw Error("Disabled");
    return pairedFiles(client(this.env), action);
  }
  protected override hasProcesses() {
    return !!computer(this.env);
  }
  protected override async process(action: ProcessAction) {
    const computerPort = computer(this.env);
    if (!computerPort) throw Error("Computer unavailable");
    return computerPort.person(action);
  }
}

// Commands and control actions arrive by private RPC, never by object URL.
// Arm before a launch can become durable. Run the existing queue/monitor
// from alarms so closing the last viewer doesn't end the Process.
export class Compute extends DurableObject<Stage> {
  private running?: ReturnType<typeof fleet>;
  private manager() {
    const { env, ctx } = this;
    if (!computer(env) || !ctx.id.equals(env.COMPUTE!.idFromName("pilot"))) throw Error("Disabled");
    return (this.running ??= fleet(
      ctx.storage,
      env.TREES.getByName(sample),
      Number(env.SPRITES_TEST_PORT),
      env.SPRITES_TEST_TOKEN!,
      env.SPRITES_TEST_LIMIT_TOKEN!,
      limits(env)!,
    ));
  }
  budget() {
    return budgetReport(limits(this.env)!, this.manager().pool.spentMicros);
  }
  private async arm() {
    const storage = this.ctx.storage;
    if (((await storage.getAlarm()) ?? Infinity) > Date.now() + 100) await storage.setAlarm(Date.now() + 100);
  }
  private async admit<T>(action: () => Promise<T>) {
    // An alarm servicing an earlier command can finish while a new start
    // awaits another object. Guarantee a wake on either side of admission.
    await this.arm();
    try {
      return await action();
    } finally {
      await this.arm();
    }
  }
  async person(action: ProcessAction) {
    const manager = this.manager();
    if (action.kind === "start" || action.kind === "stop") return this.admit(() => manager.person(action));
    return manager.person(action);
  }
  async agent(thread: string, request: AgentRequest) {
    if (!thread || thread === "person") throw Error("Invalid caller");
    const manager = this.manager();
    if (request.kind === "preview") return manager.agent(thread, request);
    return this.admit(() => manager.agent(thread, request));
  }
  async alarm() {
    const manager = this.manager();
    const storage = this.ctx.storage;
    await storage.setAlarm(Date.now() + 10000);
    await manager.tick();
    await manager.pool.sweep();
    // An exact-base conflict cannot heal by retrying the same publication.
    // Retain the checkout and receipt without polling a blocked tree.
    const active = manager.store
      .active(Date.now())
      .some((id) => manager.store.read(id).info.state !== "conflict");
    const wake = manager.pool.nextSweep();
    if (active || wake !== null)
      await storage.setAlarm(active ? Date.now() + 250 : Math.max(Date.now() + 250, wake!));
    else await storage.deleteAlarm();
  }
}

export class Tree extends DurableObject<Stage> implements Copies {
  private tail: Promise<void> = Promise.resolve();

  private order<T>(fn: (store: ReturnType<typeof repository>) => Promise<T>) {
    const result = this.tail.then(() => {
      if (!valid(this.env) || !this.ctx.id.equals(this.env.TREES.idFromName(sample))) throw Error("Disabled");
      return fn(repository(this.env.BUCKET, (q, ...args) => this.ctx.storage.sql.exec(q, ...args).toArray()));
    });
    this.tail = result.then(
      () => {},
      () => {},
    );
    return result;
  }
  async scoped(r: TreeRequest) {
    try {
      const value = await this.order((store) => service(store, r));
      return { value };
    } catch (e) {
      return { error: e instanceof TreeError ? e.code : "unavailable" };
    }
  }
  // The synthetic sample is fixed and fits the test provider.
  forLaunch() {
    return this.current();
  }
  current() {
    return this.order(async (store) => {
      const {
        head: { revision, revisionId },
      } = await store.open();
      return { revision, revisionId };
    });
  }
  checkout(base: Base) {
    return this.order((store) => store.checkout(base));
  }
  publish(proposal: Publication) {
    return this.order((store) => store.publish(proposal));
  }
}

function client(env: Stage) {
  return new TreeClient(sample, async (r) => {
    const result = await env.TREES.getByName(sample).scoped(r);
    if ("error" in result) throw new TreeError(result.error!);
    return result.value;
  });
}
function scoped(env: Stage, sql: Sql) {
  return new WorkingTree(client(env), {
    exec: sql,
    prepare: (q) => ({ get: (...args) => sql(q, ...args)[0], run: (...args) => sql(q, ...args) }),
  });
}

const direct = filesOnly("files", sample, "Pilot sample");
export class Authority extends Plain {
  protected override async placement(id: string, child: boolean): Promise<Placement> {
    const plain = await super.placement(id, child);
    const env = this.env;
    // A delegated Thread never inherits the owner's grant.
    if (child || !valid(env)) return plain;
    const port = computer(env);
    const defaults = port ? offer.defaults : selection(direct);
    return {
      grant: plain.grant,
      resources: defaults,
      services(sql) {
        const files = scoped(env, sql);
        return {
          defaults,
          resources: () => (port ? [direct, ...offer.options] : [direct]),
          ...(port
            ? {
                processes: processTools(
                  {
                    person: async () => {
                      throw Error("Owner access required");
                    },
                    agent: async (thread, request) => {
                      // RPC adds a disposal symbol. Pi journals only strict JSON values.
                      const reply = await computer(env)!.agent(thread, request);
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
          files: nativeFiles((tree) =>
            tree === sample && valid(env) ? { id: profile, files, writable: true } : undefined,
          ),
        };
      },
    };
  }
}
