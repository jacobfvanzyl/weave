import { writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sandbox } from "./support.ts";

import assert from "node:assert/strict";
import { test } from "node:test";
import { dockerSandbox } from "../engine/docker/sandbox.ts";
import { selectSandbox } from "../engine/sandbox.ts";

test("owner limits and Project image narrow the set of prepared Environments without creating a machine", () => {
  const image = "sha256:" + "a".repeat(64);
  const other = "sha256:" + "b".repeat(64);
  const provider = dockerSandbox("bazzite", image, "lab");
  const options = {
    project: "project-a",
    tree: "tree",
    thread: "one",
    root: "/work",
    defaults: { id: "base", version: other },
    overrides: new Map([["project-a", { id: "rust-node", version: image }]]),
    policy: {
      idleMs: 2000,
      computers: ["lab", "offline", "base"],
      profile: { id: "private", trust: "owner", requires: { tools: ["rustc", "node"] } },
      authorize: () => true,
    },
    providers: [
      { ...provider, id: "denied" },
      { ...provider, id: "offline", online: () => false },
      dockerSandbox("bazzite", other, "base"),
      provider,
    ],
  };
  const selected = selectSandbox(options);
  assert.throws(() =>
    selectSandbox({
      ...options,
      policy: { ...options.policy, authorize: (_, action) => action !== "files" },
    }),
  );
  assert.equal(selected.provider.id, "lab");
  assert.equal(selected.name, "rust-node");
  const defaults = selectSandbox({ ...options, project: "project-b" });
  assert.equal(defaults.provider.id, "base");
  assert.notEqual(defaults.environment.version, selected.environment.version);
  assert.notEqual(selectSandbox({ ...options, thread: "two" }).identity, selected.identity);
  assert.notEqual(
    selectSandbox({ ...options, providers: [dockerSandbox("elsewhere", image, "lab")] }).identity,
    selected.identity,
  );
  assert.throws(() => selectSandbox({ ...options, policy: { ...options.policy, computers: ["base"] } }));
  assert.throws(() =>
    selectSandbox({
      ...options,
      policy: { ...options.policy, profile: { ...options.policy.profile, maxCpus: 1 } },
    }),
  );
  assert.throws(() => selectSandbox({ ...options, policy: { ...options.policy, authorize: () => false } }));
  assert.throws(() => dockerSandbox("bazzite", "rust:latest"));
});

test("Docker CLI fixture pins ownership across reopen and keeps command bytes off argv", async (t) => {
  const { root, db } = sandbox(t);
  const path = process.env.PATH;
  t.after(() => {
    process.env.PATH = path;
  });
  const image = "sha256:" + "a".repeat(64);
  const id = "b".repeat(64);
  const ref = "c".repeat(64);
  const instance = crypto.randomUUID();
  const processId = crypto.randomUUID();
  writeFileSync(
    join(root, "docker"),
    `#!/bin/sh
set -eu
cd "${root}"
echo "$@" >> calls
test "$1" = --context && test "$2" = isolated || exit 10
shift 2
case "$1" in
  ps) if test -f status; then echo ${id}; fi ;;
  create) echo created > status; echo ${id} ;;
  inspect) echo "/weave-wve381-${instance} ${image} ${instance} none 0 $(/bin/cat status)" ;;
  start) test "$2" = ${id}; echo running > status ;;
  exec) test "$3" = ${id}
    test "$4" = /usr/bin/env
    test "$7" = /usr/local/libexec/verifier.mjs
    exec "${process.execPath}" --input-type=module -e '
      import { SandboxPipe } from "${new URL("../engine/docker/pipe.ts", import.meta.url)}";
      import { appendFileSync, existsSync, writeFileSync } from "node:fs";
      let count = 0;
      new SandboxPipe(process.stdin, process.stdout, (_, bytes) => {
        if (++count === 3) process.exit(1);
        return bytes;
      }, async (bytes) => {
        const request = JSON.parse(bytes.toString());
        if (request.id !== "${processId}") throw Error("wrong process");
        if (request.action === "read") return Buffer.from(JSON.stringify({
          id: request.id, socket: "/tmp/compute-example/ctl", stdout: 0,
          stderr: 0, frames: [], exit: {kind: "exited", code: 0}
        }));
        if (request.action === "start") {
          writeFileSync("launch", bytes);
          return Buffer.alloc(0);
        }
        appendFileSync("controls", request.control.kind + " ");
        if (existsSync("drop-reply")) process.exit(1);
        return Buffer.from("ok");
      });
    ' ;;
  rm) test "$3" = ${id}; /bin/rm status ;;
  *) exit 11;;
esac
`,
    { mode: 0o700 },
  );
  process.env.PATH = root;
  const provider = dockerSandbox("isolated", image);
  const state = db("owner");
  const m = provider.open(instance, state);
  await m.acquire();
  const bytes = Buffer.from([0, 1, 255, 10]);
  t.after(() => m.close());
  const exchange = async () => {
    const response = [];
    for await (const b of m.channel!(
      ref,
      (async function* () {
        yield bytes;
      })(),
      () => true,
    ))
      response.push(b);
    assert.deepEqual(Buffer.concat(response), bytes);
  };
  await exchange();
  await exchange();
  assert.equal(readFileSync(join(root, "calls"), "utf8").match(/verifier[.]mjs/g)?.length, 1);
  await assert.rejects(exchange(), /interrupted/);
  assert.equal(readFileSync(join(root, "calls"), "utf8").match(/verifier[.]mjs/g)?.length, 1);
  await exchange();
  assert.equal(readFileSync(join(root, "calls"), "utf8").match(/verifier[.]mjs/g)?.length, 2);
  const remote = await m.start({ id: processId, script: "private-marker", directory: ref });
  assert.equal((await m.read(remote)).exit?.kind, "exited");
  assert.match(readFileSync(join(root, "launch"), "utf8"), /private-marker/);
  await m.write(remote, Buffer.from("private-marker"));
  await m.resize(remote, { columns: 120, rows: 40 });
  await m.stop(remote);
  assert.equal(readFileSync(join(root, "controls"), "utf8"), "write resize stop ");
  assert.equal(readFileSync(join(root, "calls"), "utf8").match(/ exec /g)?.length, 2);
  // The helper saw the write, then the transport went away before its reply.
  writeFileSync(join(root, "drop-reply"), "");
  await assert.rejects(m.write(remote, Buffer.from("once")), /interrupted/);
  assert.deepEqual(await m.lookup(processId), remote);
  assert.equal(readFileSync(join(root, "controls"), "utf8"), "write resize stop write ");
  await m.close();
  const next = provider.open(instance, state);
  assert.deepEqual(await next.lookup(processId), remote);
  const status = join(root, "status");
  writeFileSync(status, "running");
  const marker = join(root, "docker");
  const body = readFileSync(marker, "utf8");
  writeFileSync(marker, body.replace("none 0", "bridge 0"));
  await assert.rejects(next.destroy(), /Unverified/);
  writeFileSync(marker, body);
  await next.destroy();
  assert.equal(await next.exists(), false);
  const log = readFileSync(join(root, "calls"), "utf8");
  assert.match(log, /--network none/);
  assert.match(log, /--cap-drop ALL/);
  assert.match(log, /--security-opt no-new-privileges/);
  assert.doesNotMatch(log, /private-marker|--volume|--mount|--privileged/);
  assert.equal(log.match(/ exec /g)?.length, 4);
  assert.equal(log.match(/ create /g)?.length, 1);
});
