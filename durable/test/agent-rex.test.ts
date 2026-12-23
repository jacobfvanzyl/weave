import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { forward, readProfile } from "../agent/rex.ts";

test("pin the Rex peer before creating a forward and keep it out of visible Sessions", async (t) => {
  const dir = mkdtempSync("/tmp/wve-rex-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "route.json");
  const log = join(dir, "calls");
  const config = {
    rex: join(dir, "rex"),
    location: "fixture",
    host: crypto.randomUUID(),
    owner: crypto.randomUUID(),
    server: "https://machine.example.ts.net:8443",
    remote: "/private/agent.sock",
    session: crypto.randomUUID(),
  };
  writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
  assert.deepEqual(readProfile(dir), config);
  chmodSync(file, 0o644);
  assert.throws(() => readProfile(dir), /private/);
  chmodSync(file, 0o600);
  writeFileSync(file, JSON.stringify({ ...config, server: "https://other.example" }));
  assert.throws(() => readProfile(dir));
  writeFileSync(
    config.rex,
    `#!/bin/sh
set -eu
test "$1" = "--autostart=false"
test "$5" = "${config.server}"
shift 5
if [ "$1" = forward ]; then
    printf '%s\\n' "$@" >> "${log}"
    exit 0
fi
case "$3" in
  server.status) echo '{"host_id":"${config.host}"}' ;;
  session.list) echo '{"sessions":[{"label":"daily","session_id":"visible"}]}' ;;
  session.create)
    test "$4" = '{"label":"weave-agent-${config.session}"}'
    echo '{"session_id":"private"}' ;;
  session.view)
    test "$4" = '{"session_id":"private"}'
    if [ -e "${dir}/occupied" ]; then
      echo '{"session_id":"private","label":"weave-agent-${config.session}","windows":[{}]}'
    elif [ -e "${dir}/renamed" ]; then
      echo '{"session_id":"private","label":"daily"}'
    else
      echo '{"session_id":"private","label":"weave-agent-${config.session}"}'
    fi ;;
  *) exit 2 ;;
esac
`,
    { mode: 0o700 },
  );
  await assert.rejects(forward(dir, { ...config, host: crypto.randomUUID() }), /Unexpected Rex host/);
  writeFileSync(join(dir, "occupied"), "");
  await assert.rejects(forward(dir, config), /without windows/);
  assert.equal(existsSync(log), false);
  rmSync(join(dir, "occupied"));
  writeFileSync(join(dir, "renamed"), "");
  await assert.rejects(forward(dir, config), /without windows/);
  assert.equal(existsSync(log), false);
  rmSync(join(dir, "renamed"));
  assert.equal(await forward(dir, config), 0);
  assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), [
    "forward",
    "new",
    "-s",
    "private",
    "-L",
    join(dir, "agent.sock") + ":" + config.remote,
  ]);
});
