import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Connection, HostProvider } from "../../compute/engine/host.ts";
import { DatabaseSync } from "node:sqlite";
import { commands } from "../../compute/engine/commands.ts";
import { exerciseEnvironment, example, operation, replica } from "./environment-machine.ts";
import { exercise, plain, until } from "./machine.ts";
import { bindEnvironment } from "../../compute/engine/environment.ts";
import { bootstrap } from "../../compute/engine/bootstrap.ts";
import { binary, permanent } from "./permanent.ts";

test(
  "permanent Computer retains files and running work across client reconnects",
  { skip: !binary },
  async (t) => {
    const { dir, root, connector, start, placement } = permanent(t);
    await start();
    await exercise(
      t,
      join(dir, "private.db"),
      placement,
      (options) => new HostProvider({ ...options, connector }),
      () => connector,
    );
    assert.equal(readFileSync(join(root, "project/count"), "utf8"), "proof\n");
  },
);

test(
  "the execution Host enforces the last absolute deadline without a connected controller",
  { skip: !binary },
  async (t) => {
    const { connector, start } = permanent(t);
    await start();
    const client = new Connection(connector);
    t.after(() => client.close());
    const environment = "weave-env-" + crypto.randomUUID();
    const id = crypto.randomUUID();
    const definition = bindEnvironment(plain, plain);
    await client.call("bootstrap", "", bootstrap(definition, { directory: environment, create: true }));
    const deadline = Date.now() + 1200;
    const untilTime = deadline + 1800;
    const program = { mode: "background", command: "read -r line" };
    await client.call("spawn", id, { start: { directory: "", environment, deadline, program } });
    await client.call("extend", id, { deadline: untilTime });
    await client.call("extend", id, { deadline: untilTime });
    await assert.rejects(client.call("extend", id, { deadline }), /refused/);
    client.close();
    await delay(Math.max(0, deadline - Date.now() + 100));
    const observer = new Connection(connector);
    t.after(() => observer.close());
    const inspect = () => observer.call<{ exit: { kind: string } | null }>("observe", id, { cursor: 0 });
    assert.equal((await inspect()).exit, null);
    await until(async () => (await inspect()).exit?.kind === "cancelled");
    assert.ok(Date.now() >= untilTime);
    await assert.rejects(observer.call("extend", id, { deadline: untilTime + 10000 }), /refused/);
    await observer.call("finish", id);
  },
);

test(
  "Host restart retains exit proof and fences a writer whose outcome was lost",
  { skip: !binary },
  async (t) => {
    const { root, connector, start } = permanent(t);
    const done = crypto.randomUUID(),
      live = crypto.randomUUID();
    const stop = await start();
    const client = new Connection(connector);
    t.after(() => client.close());
    const environment = "weave-env-" + crypto.randomUUID();
    const definition = bindEnvironment(plain, plain);
    const command = {
      start: { directory: "", environment, program: { mode: "command", command: "echo once >>count" } },
    };
    assert.deepEqual(await client.call("spawn", done, command), { refused: true });
    await client.call("bootstrap", "", bootstrap(definition, { directory: environment, create: true }));
    await client.call("spawn", done, command);
    await until(async () => !!(await client.call<{ exit: unknown }>("observe", done, { cursor: 0 })).exit);
    await client.call("finish", done);
    const waiting = {
      start: {
        directory: "",
        environment,
        program: { mode: "background", command: "echo once >>started; read -r line" },
      },
    };
    assert.deepEqual(await client.call("spawn", live, waiting), { refused: true });
    await client.call("bootstrap", "", bootstrap(definition, { directory: environment, create: false }));
    await client.call("spawn", live, waiting);
    await until(async () => existsSync(join(root, "started")));
    await stop();
    await start();
    const reconnected = new Connection(connector);
    t.after(() => reconnected.close());
    await reconnected.call("spawn", done, command);
    assert.deepEqual((await reconnected.call<{ exit: unknown }>("observe", done, { cursor: 0 })).exit, {
      kind: "exited",
      code: 0,
    });
    await reconnected.call("spawn", live, waiting);
    assert.equal(await reconnected.call("observe", live, { cursor: 0 }), null);
    await assert.rejects(reconnected.call("finish", live), /refused/);
    assert.deepEqual(await reconnected.call("spawn", crypto.randomUUID(), command), { refused: true });
    for (const file of ["count", "started"]) assert.equal(readFileSync(join(root, file), "utf8"), "once\n");
  },
);

test(
  "a permanent Computer checks its approved installation across reattachment and real restarts",
  { skip: !binary },
  async (t) => {
    const { dir, root, state, connector, start, placement } = permanent(t);
    let stop = await start();
    await exerciseEnvironment(
      t,
      join(dir, "private.db"),
      placement,
      (options) => new HostProvider({ ...options, connector }),
      async () => {
        await stop();
        stop = await start();
      },
    );
    assert.deepEqual(readdirSync(root), []);
    const prefixes = readdirSync(state).filter((name) => name.startsWith("weave-env-"));
    assert.equal(prefixes.length, 1);
    assert.equal(readFileSync(join(state, prefixes[0], "order"), "utf8"), "DEP");
  },
);

test(
  "failed setup on a permanent Host is private, never repeated and leaves the checkout untouched",
  { skip: !binary },
  async (t) => {
    const { root, state, connector, start, placement } = permanent(t);
    await start();
    writeFileSync(join(root, "owned"), "keep");
    const plan = example(placement.tree, "echo private-script >&2; printf x >> ../../attempts; exit 7");
    const target = { ...placement, environment: plan.environment };
    const db = new DatabaseSync(":memory:");
    const provider = new HostProvider({ db, placement: target, connector, replica, plan });
    t.after(async () => {
      await provider.close();
      db.close();
    });
    for (const key of ["fail", "retry"]) {
      const result = await commands(provider).start(operation(target, key, "rm owned"));
      assert.deepEqual(result, { state: "failed", text: "Environment preparation failed" });
      assert.equal(await provider.reconcile(key), null);
    }
    assert.equal(readFileSync(join(root, "owned"), "utf8"), "keep");
    const dir = String(db.prepare("SELECT directory FROM preparation").get()?.directory);
    assert.equal(readFileSync(join(state, "../attempts"), "utf8"), "x");
    assert.equal(existsSync(join(state, dir)), false);
    assert.deepEqual(await provider.inspect(placement.computer.id), placement.computer);
  },
);

test(
  "changing the private directory after verification blocks a fresh launch",
  { skip: !binary },
  async (t) => {
    const { connector, state, root, start } = permanent(t);
    await start();
    const client = new Connection(connector);
    t.after(() => client.close());
    const directory = "weave-env-" + crypto.randomUUID();
    const prefix = join(state, directory);
    const definition = bindEnvironment(plain, plain);
    await client.call("bootstrap", "", bootstrap(definition, { directory, create: true }));
    renameSync(prefix, prefix + ".old");
    mkdirSync(prefix, { mode: 0o700 });
    const program = { mode: "command", command: "touch must-not-run" };
    const request = { start: { environment: directory, directory: "", program } };
    assert.deepEqual(await client.call("spawn", crypto.randomUUID(), request), { refused: true });
    assert.equal(existsSync(join(state, "writer")), false);
    assert.equal(existsSync(join(root, "must-not-run")), false);
  },
);

test(
  "a setup collision or directory swap never removes the other directory",
  { skip: !binary },
  async (t) => {
    const { connector, state, start } = permanent(t);
    await start();
    const link = new Connection(connector);
    t.after(() => link.close());
    const occupied = "weave-env-" + crypto.randomUUID();
    mkdirSync(join(state, occupied));
    writeFileSync(join(state, occupied, "keep"), "original");
    await assert.rejects(
      link.call(
        "bootstrap",
        "",
        bootstrap(bindEnvironment(plain, plain), {
          directory: occupied,
          create: true,
        }),
      ),
      /refused/,
    );
    assert.equal(readFileSync(join(state, occupied, "keep"), "utf8"), "original");

    const replacement = "weave-env-" + crypto.randomUUID();
    const plan = example(
      "fixture",
      ['mv "$HOME" "$HOME.old"', 'mkdir "$HOME"', 'printf replacement > "$HOME/keep"', "exit 7"].join("\n"),
    );
    await assert.rejects(
      link.call(
        "bootstrap",
        "",
        bootstrap(bindEnvironment(plan, plan), {
          directory: replacement,
          create: true,
        }),
      ),
      /refused/,
    );
    assert.equal(readFileSync(join(state, replacement, "keep"), "utf8"), "replacement");
    assert.ok(existsSync(join(state, replacement + ".old", "bin/fixture-tool")));
  },
);

test(
  "the Host can finish after its controller disconnects and a new controller only verifies",
  { skip: !binary },
  async (t) => {
    const { dir, connector, start, placement } = permanent(t);
    await start();
    const setup = [
      "printf P >> order",
      "touch ../../started",
      "for attempt in {1..100}; do test ! -f ../../continue || exit 0; sleep 0.05; done",
      "exit 1",
    ].join("\n");
    const { tree, computer, profile } = placement;
    const open = () => {
      const db = new DatabaseSync(join(dir, "private.db"));
      const plan = example(tree, setup);
      const provider = new HostProvider({
        connector,
        placement: { ...placement, environment: plan.environment },
        plan,
        db,
        replica,
      });
      return {
        provider,
        close: async () => {
          await provider.close();
          db.close();
        },
      };
    };
    const first = open();
    const lease = await first.provider.acquire({
      key: "lost",
      computer: computer.id,
      profile,
      tree,
      revision: 1,
      environment: first.provider.binding().placement.environment,
      directory: "",
      program: { mode: "command", command: "fixture-tool" },
    });
    const pending = assert.rejects(first.provider.prepare(lease), /Environment preparation failed/);
    await until(async () => existsSync(join(dir, "started")));
    await first.close();
    await pending;
    writeFileSync(join(dir, "continue"), "ok");
    const recovered = open();
    t.after(recovered.close);
    await recovered.provider.prepare(lease);
    await recovered.provider.attach(lease);
    await recovered.provider.spawn(lease);
    await until(async () => !!(await recovered.provider.reconcile("lost"))?.exit);
    assert.deepEqual(await commands(recovered.provider).publish({ key: "lost" }), {
      state: "succeeded",
      revision: 1,
      text: "DEPx",
    });
  },
);
