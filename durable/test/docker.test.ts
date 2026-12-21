import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { DockerProvider } from "../../compute/engine/docker/index.ts";
import type { Connector } from "../../compute/engine/host.ts";
import { commands } from "../../compute/engine/commands.ts";
import { exercise, plain, until } from "./machine.ts";
import { controller, operation as placed, selection } from "./pool.ts";
import { example, exerciseEnvironment, operation, replica } from "./environment-machine.ts";
import { exerciseGit } from "./git-machine.ts";
import { Processes } from "../../compute/processes/index.ts";
import { info, logs, start } from "./process-fixture.ts";

const context = process.env.WEAVE_TEST_DOCKER_CONTEXT;
const image = process.env.WEAVE_TEST_DOCKER_IMAGE;
const broken = process.env.WEAVE_TEST_DOCKER_BROKEN_IMAGE;
const placement = {
  computer: {
    id: "disposable",
    lifetime: "managed" as const,
    capabilities: { os: "linux", arch: process.env.WEAVE_TEST_DOCKER_ARCH ?? "x86_64", tools: ["bash"] },
  },
  tree: "fixture",
  environment: plain.environment,
  profile: { id: "small", trust: "isolated", requires: { os: "linux" }, maxCpus: 1, maxMemoryMiB: 256 },
};
function docker(...args: string[]) {
  return execFileSync("docker", ["--context", context!, ...args], {
    encoding: "utf8",
    timeout: 30000,
  }).trim();
}
function find(db: DatabaseSync) {
  const machine = JSON.parse(String(db.prepare("SELECT machine FROM computer").get()?.machine));
  return machine?.id as string | undefined;
}
function absent(id: string) {
  assert.equal(docker("ps", "-aq", "--filter", "id=" + id), "");
}

test(
  "Docker shares one managed Computer until the last explicit Process stop",
  {
    skip: !context || !image,
    timeout: 60000,
  },
  async (t) => {
    const db = new DatabaseSync(":memory:");
    const provider = new DockerProvider({
      db,
      placement,
      plan: plain,
      replica,
      context: context!,
      image: image!,
    });
    const { pool } = controller(
      t,
      [{ provider, online: () => true, price: { runMicros: 1, hourMicros: 2, warmMinuteMicros: 0 } }],
      4,
    );
    const { tree, environment, profile } = placement;
    const service = new Processes({
      pool,
      pollMs: 60,
      select: () => ({ tree, compute: "default" }),
      policy: () => ({
        resolve: () => ({ tree, environment, profile, grant: "grant", revision: 1, maxCostMicros: 4 }),
        current: () => true,
      }),
    });
    try {
      const id = await start(service, { key: "tty", shell: "sh" });
      await until(async () => (await info(service, id)).state === "running");
      const container = find(db)!;
      assert.ok(container);
      const before = (await info(service, id)).deadline!;
      await service.person({ kind: "extend", id, key: "hour", hours: 1 });
      await until(async () => (await info(service, id)).deadline === before + 3600000);
      await service.person({
        kind: "input",
        id,
        key: "line",
        text: "printf token > flag; printf 'done-%s\\n' ok\n",
        epoch: 0,
      });
      await until(async () => !!(await logs(service, id, 0, true)).screen?.includes("done-ok"));
      const cmd = await start(service, { key: "read", command: "cat flag; exit 7" });
      await until(async () => (await info(service, cmd)).state === "failed");
      assert.equal((await logs(service, cmd)).text, "token");
      assert.equal((await info(service, cmd)).published, 1);
      assert.equal(find(db), container);
      assert.equal(pool.spentMicros, 4);
      await service.person({ kind: "stop", id, key: "stop" });
      await until(async () => (await info(service, id)).state === "cancelled");
      assert.equal((await info(service, id)).published, 1);
      absent(container);
    } finally {
      await service.close();
      await provider.close();
      const id = find(db);
      if (id && docker("ps", "-aq", "--filter", "id=" + id)) docker("rm", "-fv", id);
      db.close();
    }
  },
);

test(
  "a second Thread reuses the warm container before explicit idle release",
  { skip: !context || !image },
  async (t) => {
    const db = new DatabaseSync(":memory:");
    const provider = new DockerProvider({
      db,
      placement,
      plan: plain,
      replica,
      context: context!,
      image: image!,
    });
    const { pool } = controller(
      t,
      [{ provider, online: () => true, price: { runMicros: 0, warmMinuteMicros: 0 } }],
      0,
      60000,
    );
    t.after(async () => {
      await provider.close();
      db.close();
    });
    const { tree, computer, environment, profile } = placement;
    const run = async (caller: string, command: string) => {
      const service = pool.service(caller, {
        resolve: () => ({ tree, environment, profile, grant: "fixture", revision: 1, warmMs: 60000 }),
        current: () => true,
      });
      const op = placed(service, "run", command, {
        ...selection,
        tree,
        directory: "",
        environment: environment.id,
      });
      assert.ok(["retry", "publish"].includes((await service.start(op))!.state));
      await until(async () => (await service.reconcile!(op))?.state === "publish");
      assert.equal((await service.publish!(op))?.state, "succeeded");
      assert.ok(find(db));
      return find(db)!;
    };
    const first = await run("writer", "printf attached > proof");
    try {
      assert.equal(await run("reader", 'test "$(cat proof)" = attached'), first);
      assert.equal(pool.status(computer.id).retained, 2);
    } finally {
      await pool.sweep(computer.id);
    }
    absent(first);
  },
);

test(
  "a network-disabled Docker Computer uses ordinary Git via the broker",
  { skip: !context || !image },
  async (t) => {
    await exerciseGit(
      t,
      placement,
      (options) => new DockerProvider({ ...options, context: context!, image: image! }),
    );
  },
);

test(
  "Docker uses the same checked Environment across real container restarts",
  { skip: !context || !image },
  async (t) => {
    const temp = mkdtempSync(join(tmpdir(), "weave-environment-"));
    t.after(() => rmSync(temp, { recursive: true, force: true }));
    let id: string | undefined;
    await exerciseEnvironment(
      t,
      join(temp, "state.db"),
      placement,
      (options) => new DockerProvider({ ...options, context: context!, image: image! }),
      async (db) => {
        const owned = find(db);
        assert.ok(owned);
        id ??= owned;
        assert.equal(id, owned);
        assert.equal(docker("restart", "--timeout", "2", owned), owned);
      },
    );
    assert.ok(id);
    absent(id);
  },
);

test(
  "setup failure disposes the owned container before any Project command can run",
  { skip: !context || !image },
  async (t) => {
    const db = new DatabaseSync(":memory:");
    const plan = example(placement.tree, "echo private-setup; exit 7");
    const target = { ...placement, environment: plan.environment };
    const provider = new DockerProvider({
      context: context!,
      image: image!,
      db,
      placement: target,
      plan,
      replica,
    });
    t.after(async () => {
      await provider.close();
      db.close();
    });
    const release = provider.release.bind(provider);
    let id: string | undefined;
    provider.release = async (lease) => {
      id = find(db);
      await release(lease);
    };
    const result = await commands(provider).start(operation(target, "never", "echo not-run"));
    assert.deepEqual(result, { state: "failed", text: "Environment preparation failed" });
    assert.equal(await provider.reconcile("never"), null);
    assert.ok(id);
    absent(id);
    assert.equal(db.prepare("SELECT directory FROM preparation").get(), undefined);
  },
);

test(
  "disposable Docker Computer passes the Host contract and removes only its own container",
  { skip: !context || !image },
  async (t) => {
    const temp = mkdtempSync(join(tmpdir(), "wve327-"));
    const file = join(temp, "provider.db");
    let id: string | undefined;
    function connector(): Connector {
      const db = new DatabaseSync(file, { readOnly: true });
      id = find(db);
      db.close();
      assert.ok(id);
      assert.equal(
        docker(
          "container",
          "inspect",
          "--format",
          "{{.HostConfig.Memory}} {{.HostConfig.NanoCpus}} {{.HostConfig.PidsLimit}} {{.HostConfig.NetworkMode}} {{.Config.User}} {{len .Mounts}}",
          id,
        ),
        "268435456 1000000000 256 none 65534:65534 0",
      );
      return [
        "docker",
        "--context",
        context!,
        "exec",
        "-i",
        id,
        "/usr/local/bin/weave-compute-host",
        "connect",
        "/weave",
      ];
    }
    t.diagnostic("Private test receipts: " + file);
    await exercise(
      t,
      file,
      placement,
      (options) => new DockerProvider({ ...options, context: context!, image: image! }),
      connector,
    );
    assert.ok(id);
    absent(id);
    t.after(() => rmSync(temp, { recursive: true, force: true }));
  },
);

test(
  "failed startup cleans up a container with no Host executable",
  { skip: !context || !broken },
  async (t) => {
    const db = new DatabaseSync(":memory:");
    const provider = new DockerProvider({
      context: context!,
      image: broken!,
      plan: plain,
      db,
      placement,
      replica: { revision: () => 1, checkpoint: () => 1 },
    });
    t.after(async () => {
      await provider.close();
      db.close();
    });
    const release = provider.release.bind(provider);
    let id: string | undefined;
    provider.release = async (lease) => {
      id = find(db);
      await release(lease);
    };
    const result = await commands(provider).start({
      key: "fail",
      name: "weave_shell",
      args: { command: "false" },
      target: {
        tree: "fixture",
        revision: 1,
        placement: {
          computer: placement.computer.id,
          environment: placement.environment,
          profile: placement.profile,
        },
      },
    });
    assert.equal(result.state, "failed");
    assert.ok(id);
    absent(id);
  },
);

test(
  "recovery refuses to remove a container with a mismatched ownership receipt",
  { skip: !context || !image },
  async (t) => {
    const db = new DatabaseSync(":memory:");
    const open = () =>
      new DockerProvider({
        context: context!,
        image: image!,
        plan: plain,
        db,
        placement,
        replica: { revision: () => 1, checkpoint: () => 1 },
      });
    let provider = open();
    t.after(async () => {
      await provider.close();
      db.close();
    });
    const lease = await provider.acquire({
      key: "ownership",
      tree: placement.tree,
      computer: placement.computer.id,
      environment: placement.environment,
      profile: placement.profile,
      revision: 1,
      directory: "",
      program: { mode: "command", command: "true" },
    });
    await provider.prepare(lease);
    await provider.detach(lease);
    const id = find(db);
    assert.ok(id);
    await provider.close();
    const original = String(db.prepare("SELECT machine FROM computer").get()!.machine);
    const restore = db.prepare("UPDATE computer SET machine=?");
    try {
      restore.run(JSON.stringify({ ...JSON.parse(original), label: crypto.randomUUID() }));
      provider = open();
      await assert.rejects(provider.release(lease), /Cannot verify container/);
      assert.equal(docker("container", "inspect", "--format", "{{.State.Status}}", id), "running");
    } finally {
      await provider.close();
      restore.run(original);
      provider = open();
      await provider.release(lease);
    }
    absent(id);
  },
);
