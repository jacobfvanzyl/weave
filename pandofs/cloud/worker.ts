// Optional local-only Worker bundle. No private package in the public build.
import { DurableObject } from "cloudflare:workers";
import { TreeClient, TreeError, type TreeRequest } from "@pandofs/contracts/sdk";
import { nativeFiles } from "../files.ts";
import { WorkingTree } from "../working-tree.ts";
import { Authority as Plain } from "../../durable/cloud/entry.ts";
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
import { service } from "./service.ts";
import { repository } from "./repository.ts";

export { default, Dispatcher, ModelGrant } from "../../durable/cloud/entry.ts";

type Stage = Env & {
  BUCKET: R2Bucket;
  TREES: DurableObjectNamespace<Tree>;
  PANDOFS_PROFILE: string;
};

function valid(env: Partial<Stage>): env is Stage {
  return !!env.TREES && !!env.BUCKET && development(env.PUBLIC_URL ?? "", env.PANDOFS_PROFILE);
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
  checkout(base: Base) {
    return this.order((store) => store.checkout(base));
  }
  publish(proposal: Publication) {
    return this.order((store) => store.publish(proposal));
  }
}

function scoped(env: Stage, sql: Sql) {
  const client = new TreeClient(sample, async (r) => {
    const result = await env.TREES.getByName(sample).scoped(r);
    if ("error" in result) throw new TreeError(result.error!);
    return result.value;
  });
  return new WorkingTree(client, {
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
    const defaults = selection(direct);
    return {
      grant: plain.grant,
      resources: defaults,
      services(sql) {
        const files = scoped(env, sql);
        return {
          defaults,
          resources: () => [direct],
          session: () => null,
          files: nativeFiles((tree) =>
            tree === sample && valid(env) ? { id: profile, files, writable: true } : undefined,
          ),
        };
      },
    };
  }
}
