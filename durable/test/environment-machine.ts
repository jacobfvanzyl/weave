import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import { SpawnRefused } from "../../compute/contract/index.ts";
import { commands } from "../../compute/engine/commands.ts";
import { resolveEnvironment, reviewEnvironment } from "../../compute/engine/environment.ts";
import type { ComputerOptions } from "../../compute/engine/leased.ts";
import type { HostProvider } from "../../compute/engine/host.ts";
import type { Placement } from "../../compute/engine/placement.ts";
import { until } from "./machine.ts";

export function example(tree: string, projectSetup = "printf P >> order") {
  const body = '#!/bin/bash\nprintf x >> "$HOME/calls"\ncat "$HOME/order" "$HOME/calls"\n';
  const requirements = {
    tree,
    personal: {
      id: "personal",
      version: "1",
      setup: 'test "$PWD" = "$HOME" && test -z "$WEAVE_SETUP_CANARY" || exit 1\nprintf D >> order',
    },
    environment: {
      id: "example",
      version: "1",
      tools: [
        { name: "fixture-tool", installed: true, sha256: createHash("sha256").update(body).digest("hex") },
      ],
      setup: "printf '%s' '" + body + "' > bin/fixture-tool\nchmod 700 bin/fixture-tool\nprintf E >> order",
    },
    project: { id: "project", version: "1", setup: projectSetup },
  };
  const { environment } = reviewEnvironment(requirements);
  return resolveEnvironment(requirements, { tree, project: "project", version: environment.version });
}

export function operation(placement: Placement, key: string, command: string) {
  const { computer, environment, tree, profile } = placement;
  return {
    key,
    name: "weave_shell",
    args: { command },
    target: { tree, revision: 1, placement: { computer: computer.id, environment, profile } },
  };
}

export const replica = { revision: () => 1, checkpoint: () => 1 };

export async function exerciseEnvironment(
  t: TestContext,
  file: string,
  target: Placement,
  make: (options: ComputerOptions) => HostProvider,
  restart: (db: DatabaseSync) => Promise<void>,
) {
  const plan = example(target.tree);
  const placement = { ...target, environment: plan.environment };
  const { tree, computer, profile, environment } = placement;
  let db = new DatabaseSync(file);
  const open = () => make({ db, placement, replica, plan });
  let provider = open();
  t.after(async () => {
    await provider.close();
    db.close();
  });
  async function reconnect(reboot = false) {
    await provider.close();
    if (reboot) await restart(db);
    db.close();
    db = new DatabaseSync(file);
    provider = open();
  }
  async function run(key: string, command: string) {
    const bridge = commands(provider);
    const receipt = await bridge.start(operation(placement, key, command));
    assert.ok(["retry", "publish"].includes(receipt.state), JSON.stringify(receipt));
    await until(async () => !!(await provider.reconcile(key))?.exit);
    return bridge.publish({ key });
  }

  const lease = await provider.acquire({
    key: "held",
    tree,
    profile,
    computer: computer.id,
    environment,
    revision: 1,
    directory: "",
    program: { mode: "command", command: "touch must-not-run" },
  });
  await assert.rejects(provider.attach(lease), /not prepared/);
  await provider.prepare(lease);
  await provider.attach(lease);
  await reconnect();
  await provider.prepare(lease);
  await provider.attach(lease);
  assert.deepEqual(await run("first", 'test "$HOME" != "$PWD" && fixture-tool'), {
    state: "succeeded",
    revision: 1,
    text: "DEPx",
  });
  await reconnect(true);
  // A check may hash the tool, but must never execute it, even with --version.
  assert.deepEqual(await run("second", 'fixture-tool && printf drift >> "$HOME/bin/fixture-tool"'), {
    state: "succeeded",
    revision: 1,
    text: "DEPxx",
  });
  await reconnect(true);
  await assert.rejects(provider.spawn(lease), SpawnRefused);
  assert.equal(await provider.reconcile("held"), null);
  assert.deepEqual(await commands(provider).start(operation(placement, "drift", "touch must-not-run")), {
    state: "failed",
    text: "Environment preparation failed",
  });
  for (const table of ["computer", "leases", "preparation", "output"])
    assert.doesNotMatch(
      JSON.stringify(db.prepare("SELECT * FROM " + table).all()),
      /WEAVE_SETUP_CANARY|printf P|chmod 700/,
    );
  await provider.detach(lease);
  await provider.release(lease);
}
