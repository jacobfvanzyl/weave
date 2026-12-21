// Cross the real controller, native pair, private temporary store and release
// boundary together. Only the lifetime of the disposable machine is simulated.
import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { Compute, register, type ExecutionReport } from "../../compute/index.ts";
import { sandbox, simulated, untilDone } from "../../compute/test/support.ts";
import { helper, destination, hash } from "./helper.ts";
import { Direct, temporaryReturns } from "./index.ts";
import { Objects } from "./objects.test-support.ts";

test("a failed process survives losing the return acknowledgement and the whole Computer", async (t) => {
  const { root, db } = sandbox(t);
  const home = join(root, "state"),
    device = join(root, "disposable");
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(join(root, "source"));
  const source = realpathSync(join(root, "source"));
  const sourceFile = join(source, "test");
  writeFileSync(sourceFile, "input");
  writeFileSync(join(source, "old"), "delete");
  const binary = process.env.PANDOFS_ATTACH!;
  const bucket = new Objects();
  const { m } = simulated();
  let present = true,
    allowed = true,
    attempts = 0,
    launches = 0,
    released = 0;
  const recovery = temporaryReturns(bucket, { retained: async () => true, authorize: async () => allowed });
  const open = () => {
    const ledger = db("jobs");
    const workspace = new Direct({
      home,
      binary,
      db: ledger,
      local: [],
      available: () => present,
      machine: () => ({
        disposable: true,
        open: (pair, _scope, current) => {
          assert.equal(released, 0, "the removed Computer cannot contribute to recovery");
          return helper(binary, destination(device, pair), current);
        },
      }),
      recovery: {
        ...recovery,
        open: async (i, current) => {
          const store = await recovery.open(i, current);
          return {
            ...store,
            put: async (...args) => {
              await store.put(...args);
              attempts++;
              throw Error("response interrupted");
            },
          };
        },
      },
    });
    return {
      workspace,
      service: new Compute({
        computers: [register(m, db("machine"))],
        db: ledger,
        workspace,
        pollMs: 0,
        authorize: () => allowed,
      }),
    };
  };
  m.start = async (launch) => {
    assert.ok(launch.directory && "script" in launch);
    const cwd = destination(device, launch.directory).root;
    const { status } = spawnSync("/bin/sh", ["-e", "-c", launch.script], {
      cwd,
      env: { PATH: "/bin:/usr/bin" },
    });
    assert.equal(status, 7);
    present = false;
    launches++;
    return { process: launch.id, stdout: 0, stderr: 0 };
  };
  m.release = async () => {
    assert.ok(bucket.bytes.size);
    assert.equal(attempts, 1);
    rmSync(device, { recursive: true });
    released++;
  };
  let { service, workspace } = open();
  const reference = await workspace.claim(source, "here", "one", false);
  const request = {
    key: "one",
    computer: "here",
    program: { script: "printf remote >test; rm old; printf new >added; exit 7" },
    work: { kind: "directory", reference },
  } as const;
  const marker = join(home, "returns", hash(source));
  const id = (await service.exec(request)).info.id;
  await service.tick();
  assert.equal(released, 0);
  await service.close();
  ({ service } = open());
  const receipt = await untilDone(service, id);
  assert.equal(receipt.info.exitCode, 7);
  assert.equal(receipt.info.published, null);
  assert.equal(receipt.files?.state, "secured");
  assert.equal(released, 1);
  assert.equal(readFileSync(marker, "utf8"), id);
  assert.equal(existsSync(device), false);
  await service.close();
  present = true;
  ({ service } = open());
  allowed = false;
  await assert.rejects(service.resume(id));
  allowed = true;
  assert.equal(readFileSync(sourceFile, "utf8"), "input");
  writeFileSync(sourceFile, "concurrent");
  const conflict = (await service.resume(id)) as ExecutionReport;
  assert.equal(conflict.files?.state, "conflict");
  assert.equal(readFileSync(sourceFile, "utf8"), "concurrent");
  const [variant] = conflict.files?.variants ?? [];
  assert.ok(variant);
  await assert.rejects(service.resume(id, { unknown: "remote" }));
  const resolved = (await service.resume(id, { [variant.id]: "local" })) as ExecutionReport;
  assert.equal(resolved.files?.state, "applied");
  assert.equal(readFileSync(sourceFile, "utf8"), "concurrent");
  assert.equal(readFileSync(join(source, "added"), "utf8"), "new");
  assert.equal(existsSync(join(source, "old")), false);
  assert.equal(existsSync(marker), false);
  writeFileSync(sourceFile, "latest");
  assert.equal((await service.exec(request)).info.id, id);
  await service.resume(id);
  assert.equal(readFileSync(sourceFile, "utf8"), "latest");
  assert.equal(launches, 1);
  assert.equal(released, 1);
  assert.equal(attempts, 1);
  await service.close();
});
