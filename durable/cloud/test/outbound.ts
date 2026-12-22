// A real outbound Computer confined to a synthetic home and loopback Dispatcher.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { ComputerRegistration, ComputeAction } from "../../../protocol/thread/v2.ts";
import type { fixture } from "./fly-fixture.ts";
import { control } from "./process.ts";

const cli = process.env.WEAVE_TEST_TREE_CLI;
export async function outbound(
  t: TestContext,
  project: Pick<Awaited<ReturnType<typeof fixture>>, "p" | "mac">,
  id = "desk",
) {
  const { p, mac } = project;
  const home = await mkdtemp("/tmp/wc-"); // Keep Holder socket paths short on macOS.
  const env = { HOME: home, XDG_STATE_HOME: home, PATH: "/usr/bin:/bin" };
  const dir = join(home, "weave/computer");
  const run = async (...args: string[]) =>
    (await promisify(execFile)(cli!, ["compute", ...args], { env, cwd: home })).stdout;
  const prepare = () => run("prepare", id, "--url", p.origin);
  const registration = JSON.parse(await prepare()) as ComputerRegistration;
  assert.equal((await stat(join(dir, "key"))).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await prepare()), registration);
  const children: ReturnType<typeof spawn>[] = [];
  t.after(async () => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        const done = new Promise((resolve) => child.once("exit", resolve));
        child.kill();
        await done;
      }
    }
    await rm(home, { recursive: true, force: true });
  });
  function start(binary = cli!) {
    const c = spawn(binary, ["compute", "serve"], { env, cwd: home, stdio: "ignore" });
    children.push(c);
    return c;
  }
  async function manage(action: ComputeAction) {
    const reply = await mac.catalog({ kind: "compute", action });
    assert.ok(reply.kind === "compute" && reply.result.kind === "computers", JSON.stringify(reply));
    return reply.result.computers.find((r) => r.registration.id === id)!;
  }
  async function ready(after = 0) {
    for (let i = 0; i < 90; i++) {
      const r = await manage({ kind: "computers" });
      if (r.online && Number(r.lastConnected) > after) return r;
      await delay(125);
    }
    throw Error("Computer failed to connect. Exit " + children.at(-1)?.exitCode);
  }
  async function plan(key: string, command?: string) {
    const jobs = control(mac);
    const menu = await jobs.action({ kind: "resources" });
    assert.equal(menu.kind, "resources");
    const option = menu.choices.options.find((o) => o.computer === id);
    assert.ok(option);
    const approval = await jobs.action({
      kind: "plan",
      key,
      ...(command ? { command } : { shell: "bash" }),
      choice: option.id,
      expected: menu.choices.revision,
    });
    assert.equal(approval.kind, "plan");
    assert.match(approval.summary, /local OS account/);
    return approval;
  }
  async function checkout() {
    const direct = join(dir, "work");
    const names = (await readdir(direct)).filter((n) => /^weave-work-[0-9a-f-]{36}$/.test(n));
    assert.equal(names.length, 1);
    return join(direct, names[0]);
  }
  return { plan, checkout, manage, registration, ready, start, env };
}
