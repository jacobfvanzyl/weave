import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import assert from "node:assert/strict";
import { importTree } from "../../scripts/tree-import.ts";
import { privateTree, bootstrap } from "./private.ts";
import { pair } from "./client.ts";

const binary = process.env.WEAVE_TEST_TREE_CLI;
test(
  "the Rust CLI and a second device use one private tree without a Host",
  { skip: !binary || process.env.WEAVE_TEST_PRIVATE !== "1", timeout: 120000 },
  async (t) => {
    assert.ok(binary && isAbsolute(binary));
    // Keep small reads available to the tablet. Fail if the CLI tries to
    // reconstruct the large fixture through the paged directory protocol.
    const p = await privateTree(t, (cfg) => {
      const modules = cfg.manifest!.modules;
      modules["production.mjs"] = modules["pilot.mjs"];
      modules["pilot.mjs"] = {
        type: "esm",
        contents: `
          import { Tree as PrivateTree } from "./production.mjs";
          export { default, Authority, Compute, Dispatcher, ModelGrant } from "./production.mjs";
          export class Tree extends PrivateTree {
            paired(action) {
              if (action.kind === "read" && action.path === "large.bin") throw Error("Stream required");
              return super.paired(action);
            }
            // Every attempt to start the retained file at zero is cut short.
            // Only a fresh, signed Range for that revision can finish it.
            async stream(input) {
              const file = await super.stream(input);
              if (input.path !== "large.bin" || input.offset || file.size < (9 << 20)) return file;
              const reader = file.body.getReader({ mode: "byob" });
              try {
                const n = (384 << 10) + 13;
                const { value } = await reader.readAtLeast(n, new Uint8Array(n));
                return { ...file, body: new Response(value).body };
              } finally {
                await reader.cancel();
              }
            }
          }`,
      };
    });
    const dir = await mkdtemp(join(tmpdir(), "weave-cli-pair-"));
    t.after(() => rm(dir, { force: true, recursive: true }));
    const { url, code } = await p.offer("Development console");
    assert.match(url, /^ws:\/\/127\.0\.0\.1:\d+$/);
    const env = {
      HOME: dir,
      XDG_STATE_HOME: dir,
      WEAVE_DAEMON_DIR: join(dir, "no-host"),
      PATH: "/usr/bin:/bin",
    };
    async function cli(args: string[], input = Buffer.alloc(0), rejected = false) {
      const child = spawn(binary!, args, { env, cwd: dir, timeout: 20000 });
      const out: Buffer[] = [],
        err: Buffer[] = [];
      child.stdout.on("data", (b) => out.push(b));
      child.stderr.on("data", (b) => err.push(b));
      child.stdin.on("error", () => {});
      const exit = new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });
      child.stdin.end(input);
      const status = await exit;
      const diagnostic = Buffer.concat(err).toString().replaceAll(code, "[pair]");
      if (rejected) {
        assert.ok(status !== 0 && status !== null);
        assert.match(diagnostic, /changed|key reused/);
      } else assert.equal(status, 0, diagnostic);
      return Buffer.concat(out);
    }
    await p.operator("tree/initialize", bootstrap);
    await cli(["dispatcher", "connect", url, code, "--name", "Development console", "--no-host"]);
    {
      const project = JSON.parse(
        (await cli(["projects", "create", "Blue", "--key", "blue"])).toString(),
      ).project;
      assert.match(project.id, /^p-[0-9a-f]{20}$/);
      const all = JSON.parse((await cli(["projects", "list", "--json"])).toString());
      assert.equal(all[0].id, project.id);
      const target = ["--project", project.id];
      const thread = JSON.parse((await cli(["thread", "create", ...target])).toString());
      const inventory = JSON.parse((await cli(["api", "call", "project.list", "--args", "{}"])).toString());
      assert.equal(inventory.links[0].threadId, thread.threadId);
      const empty = JSON.parse((await cli(["tree", ...target, "ls"])).toString());
      const blue = randomBytes(256 << 10);
      const changed = JSON.parse(
        (
          await cli(["tree", "write", "bin/example.dat", ...target, "--expected", empty.revision], blue)
        ).toString(),
      );
      assert.equal(changed.kind, "saved");
      assert.deepEqual(await cli(["tree", "read", "bin/example.dat", ...target]), blue);
    }
    const list = JSON.parse((await cli(["tree", "ls"])).toString());
    assert.equal(list.items.length, 0);
    assert.equal(list.kind, "list");
    const path = "bin/example.dat";
    const write = ["tree", "write", path, "--expected", list.revision, "--key", "fixture", "--create-only"];
    const bytes = Buffer.from([0, 1, 13, 10, 65, 255, 216, 0]);
    const receipt = JSON.parse((await cli(write, bytes)).toString());
    assert.equal(receipt.kind, "saved");
    assert.deepEqual(await cli(["tree", "read", path]), bytes);
    const tablet = await pair(p);
    const received = await tablet.catalog({ kind: "tree", action: { kind: "read", path } });
    assert.ok(received.kind === "tree" && received.result.kind === "read");
    assert.equal(received.result.data, bytes.toString("base64"));
    const moved = await tablet.catalog({
      kind: "tree",
      action: { kind: "rename", path, to: "after", expected: receipt.revision, key: "move" },
    });
    assert.ok(moved.kind === "tree" && moved.result.kind === "saved");
    await p.restart();
    assert.deepEqual(JSON.parse((await cli(write, bytes)).toString()), receipt);
    await cli(["tree", "write", "after", "--expected", receipt.revision, "--key", "stale"], bytes, true);
    assert.deepEqual(await cli(["tree", "read", path, "--revision", receipt.revision]), bytes);
    assert.deepEqual(await cli(["tree", "read", "after"]), bytes);

    const project = join(dir, "project");
    const receipts = join(dir, "receipts");
    await mkdir(project);
    const large = randomBytes((9 << 20) + 107);
    await writeFile(join(project, "large.bin"), large);
    const plan = await importTree(project, undefined, receipts, p.operator);
    assert.ok("approval" in plan && plan.approval);
    await importTree(project, plan.approval, receipts, p.operator);
    const snapshot = JSON.parse((await cli(["tree", "ls"])).toString());
    assert.equal(snapshot.items.find((e: { path: string }) => e.path === "large.bin").size, large.length);
    const replacement = randomBytes(256 << 10);
    await cli(["tree", "write", "large.bin", "--expected", snapshot.revision], replacement);
    const streamed = await cli(["tree", "read", "large.bin", "--revision", snapshot.revision]);
    assert.ok(streamed.equals(large), "the full retained revision must match");
    assert.ok((await cli(["tree", "read", "large.bin"])).equals(replacement));
    assert.deepEqual(p.outbound, []);
  },
);
