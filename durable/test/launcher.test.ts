import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { binary, permanent } from "./permanent.ts";
import { Connection, HostProvider } from "../../compute/engine/host.ts";
import { plain, until } from "./machine.ts";
import { example, replica } from "./environment-machine.ts";
import { ComputerPool } from "../../compute/engine/pool.ts";
import { Processes } from "../../compute/processes/index.ts";
import { start, info } from "./process-fixture.ts";

test(
  "a wrapped Computer cannot run bootstrap scripts or silently change its launcher",
  { skip: !binary },
  async (t) => {
    const { state, root, dir, connector, placement, start: serve } = permanent(t);
    const wrapper = join(dir, "wrapper");
    writeFileSync(
      wrapper,
      '#!/bin/sh\n[ -n "$WEAVE_COMPUTE_ROOT" ] && [ "$PWD" = "$WEAVE_COMPUTE_ROOT" ] || exit 114\nexport WRAPPED=yes\nexec "$WEAVE_COMPUTE_SHELL" "$@"\n',
      { mode: 0o700 },
    );
    const stop = await serve(wrapper);
    const db = new DatabaseSync(join(dir, "pool.db"));
    const priv = new DatabaseSync(join(dir, "private.db"));
    const setup = example(placement.tree);
    assert.throws(
      () =>
        new HostProvider({
          db: priv,
          placement: { ...placement, environment: setup.environment },
          plan: setup,
          replica,
          connector,
          requireLauncher: true,
        }),
      /empty Environment/,
    );
    const control = new Connection(connector);
    try {
      const hello = await control.call<{ launcher: boolean; git: number }>("hello");
      assert.equal(hello.launcher, true);
      assert.equal(hello.git, 0);
      await assert.rejects(
        control.call("bootstrap", "", {
          directory: "weave-env-" + crypto.randomUUID(),
          create: true,
          script: "touch forbidden",
        }),
      );
      assert.ok(!existsSync(join(state, "forbidden")));
    } finally {
      control.close();
    }
    const provider = new HostProvider({
      db: priv,
      placement,
      plan: plain,
      replica,
      connector,
      requireLauncher: true,
    });
    const pool = new ComputerPool({
      db,
      computers: [{ provider, price: { runMicros: 0, warmMinuteMicros: 0 }, online: () => true }],
    });
    const { tree, profile, environment } = placement;
    const port = new Processes({
      pool,
      pollMs: 25,
      select: () => ({ tree, compute: "local" }),
      policy: () => ({
        resolve: () => ({ tree, profile, environment, grant: "pilot", revision: 1 }),
        current: () => true,
      }),
    });
    try {
      const source = await start(port, { key: "script", command: 'printf %s "$WRAPPED" > proof' });
      await until(async () => (await info(port, source)).state === "succeeded");
      assert.equal(readFileSync(join(root, "proof"), "utf8"), "yes");
      const term = await start(port, { key: "term", shell: "sh" });
      await until(async () => (await info(port, term)).state === "running");
      await port.person({
        kind: "input",
        key: "input",
        id: term,
        epoch: 0,
        text: 'printf %s "$WRAPPED" > tty-proof\n',
      });
      await until(
        async () =>
          existsSync(join(root, "tty-proof")) && readFileSync(join(root, "tty-proof"), "utf8") === "yes",
      );
      await port.person({ kind: "stop", id: term, key: "stop" });
      await until(async () => (await info(port, term)).state === "cancelled");
    } finally {
      await port.close();
      await pool.close();
      await provider.close();
      priv.close();
      db.close();
      await stop();
    }
    for (const args of [[], ["--launcher", "/bin/sh"], ["--launcher", join(root, "proof")]]) {
      assert.throws(
        () => execFileSync(binary!, ["serve", state, root, ...args], { timeout: 1500, stdio: "pipe" }),
        (err: unknown) => (err as { status?: number }).status === 1,
      );
    }
    const again = await serve(wrapper);
    await again();
    const open = permanent(t);
    await open.start();
    const other = new DatabaseSync(":memory:");
    const restricted = new HostProvider({
      db: other,
      placement: open.placement,
      plan: plain,
      replica,
      connector: open.connector,
      requireLauncher: true,
    });
    try {
      await assert.rejects(restricted.inspect(placement.computer.id), /Different Computer/);
    } finally {
      await restricted.close();
      other.close();
    }
  },
);
