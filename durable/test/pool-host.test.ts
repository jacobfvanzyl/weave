import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ComputerPool } from "../../compute/engine/pool.ts";
import { HostProvider } from "../../compute/engine/host.ts";
import { controller, operation, selection } from "./pool.ts";
import { binary, permanent } from "./permanent.ts";
import { plain, until } from "./machine.ts";
import { replica } from "./environment-machine.ts";

test(
  "queue for an offline permanent Host, then release without deleting its files",
  { skip: !binary },
  async (t) => {
    const { start, placement, root, connector } = permanent(t);
    const { tree, environment, profile, computer } = placement;
    const db = new DatabaseSync(":memory:");
    const provider = new HostProvider({ db, placement, connector, plan: plain, replica });
    t.after(async () => {
      await provider.close();
      db.close();
    });
    let online = false;
    const offer = { provider, online: () => online, price: { runMicros: 0, warmMinuteMicros: 10 } };
    const c = controller(t, [offer]);
    const service = c.pool.service("caller", {
      resolve: () => ({
        tree,
        environment,
        profile,
        revision: 1,
        grant: "test",
        requires: { tools: ["bash"] },
      }),
      current: () => true,
    });
    const op = operation(service, "one", "printf test >> result", {
      ...selection,
      tree,
      directory: "",
      environment: environment.id,
    });
    assert.match(service.describe(op), /permanent Computer/);
    assert.equal((await service.start(op))?.state, "retry");
    assert.equal(db.prepare("SELECT count(*) AS n FROM leases").get()?.n, 0);
    await start();
    online = true;
    assert.ok(["retry", "publish"].includes((await service.reconcile!(op))!.state));
    await until(async () => (await service.reconcile!(op))?.state === "publish");
    assert.equal((await service.publish!(op))?.state, "succeeded");
    await c.pool.sweep(computer.id);
    assert.equal(c.pool.status(computer.id).retained, 0);
    assert.equal(readFileSync(join(root, "result"), "utf8"), "test");
    assert.equal((await provider.inspect(computer.id))?.id, computer.id);
    assert.equal(c.pool.spentMicros, 0);
  },
);

test(
  "a permanent connector cannot be registered twice under different trust or Computer names",
  { skip: !binary },
  async (t) => {
    const { placement, connector } = permanent(t);
    const options = { placement, connector, plan: plain, replica };
    const make = (different: boolean) => {
      const db = new DatabaseSync(":memory:");
      const provider = new HostProvider({
        ...options,
        db,
        placement: different
          ? {
              ...placement,
              computer: { ...placement.computer, id: "other" },
              profile: { ...placement.profile, trust: "elsewhere" },
            }
          : placement,
      });
      t.after(async () => {
        await provider.close();
        db.close();
      });
      return { provider, online: () => true, price: { runMicros: 0, warmMinuteMicros: 0 } };
    };
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    const original = make(false);
    assert.throws(() => new ComputerPool({ db, computers: [original, original] }), /Duplicate/);
    assert.throws(() => new ComputerPool({ db, computers: [original, make(true)] }), /Overlapping/);
  },
);

test(
  "revocation after a writer reservation withdraws it before sending the command",
  { skip: !binary },
  async (t) => {
    const { start, placement, connector, root } = permanent(t);
    const { tree, environment, profile } = placement;
    await start();
    const db = new DatabaseSync(":memory:");
    let active = true,
      released = false;
    const provider = new HostProvider({
      db,
      placement,
      connector,
      plan: plain,
      replica: {
        binding: "isolated",
        revision: async () => 1,
        ready: async () => {},
        async reserve() {
          active = false;
          return { writer: { replica: "test", id: "writer" }, root: { device: "1", inode: "2" } };
        },
        async refused(proof) {
          assert.equal(proof.writer.id, "writer");
          released = true;
        },
        async published() {
          assert.fail("no publication expected");
        },
        async checkpointWriter() {
          return assert.fail("no writer launched");
        },
      },
    });
    t.after(async () => {
      await provider.close();
      db.close();
    });
    const c = controller(t, [{ provider, online: () => true, price: { runMicros: 0, warmMinuteMicros: 0 } }]);
    const service = c.pool.service("caller", {
      resolve: () => ({ tree, profile, environment, revision: 1, grant: "test" }),
      current: () => active,
    });
    const op = operation(service, "one", "touch never", {
      ...selection,
      tree,
      environment: environment.id,
      directory: "",
    });
    assert.equal((await service.start(op))?.state, "failed");
    assert.equal(released, true);
    assert.equal(existsSync(join(root, "never")), false);
    assert.equal(provider.inventory().busy, false);
  },
);

test(
  "a different connector to a previously bound Host fails before incompatible setup",
  { skip: !binary },
  async (t) => {
    const { start, placement, connector, root } = permanent(t);
    await start();
    const { tree, environment, profile } = placement;
    const make = (other: boolean) => {
      const db = new DatabaseSync(":memory:");
      const provider = new HostProvider({
        db,
        plan: plain,
        replica,
        connector: other ? [connector[0], connector[1], connector[2] + "/."] : connector,
        placement: other
          ? {
              ...placement,
              computer: { ...placement.computer, id: "alias" },
              profile: { ...profile, trust: "different" },
            }
          : placement,
      });
      t.after(async () => {
        await provider.close();
        db.close();
      });
      return { db, provider, online: () => true, price: { runMicros: 0, warmMinuteMicros: 0 } };
    };
    const first = make(false),
      alias = make(true);
    const offers = [first, alias];
    const c = controller(t, offers);
    const service = (trust: string) =>
      c.pool.service("caller", {
        resolve: () => ({ tree, environment, profile: { ...profile, trust }, revision: 1, grant: "test" }),
        current: () => true,
      });
    const context = { ...selection, tree, environment: environment.id, directory: "" };
    const original = service(profile.trust);
    const op = operation(original, "one", "true", context);
    await original.start(op);
    await until(async () => (await original.reconcile!(op))?.state === "publish");
    assert.equal((await original.publish!(op))?.state, "succeeded");
    offers.shift();
    await c.restart();
    const other = service("different");
    const second = operation(other, "two", "touch never", context);
    assert.equal((await other.start(second))?.state, "failed");
    assert.ok(alias.db.prepare("SELECT identity FROM host").get()?.identity);
    assert.equal(alias.db.prepare("SELECT * FROM preparation").get(), undefined);
    assert.equal(existsSync(join(root, "never")), false);
    assert.equal(other.resolve(context), null);
  },
);
