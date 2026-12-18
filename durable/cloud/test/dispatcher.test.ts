import { test } from "node:test";
import assert from "node:assert/strict";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { api, carry, directory, route } from "../transport.ts";
import { stage } from "./runtime.ts";
import { pair, socket } from "./client.ts";

const options = { timeout: 20_000 };
const rust = process.env.WEAVE_TEST_CLOUD_CLIENT;
test(
  "Rust client pairs, proves the key twice and opens a reserved Thread",
  { ...options, skip: !rust },
  async (t) => {
    const p = await stage(t);
    const { code, url } = await p.offer();
    assert.equal(url, p.url);
    await promisify(execFile)(rust!, ["--ignored", "--exact", "paired_client"], {
      timeout: 10_000,
      env: { WEAVE_TEST_CLOUD_URL: url, WEAVE_TEST_CLOUD_CODE: code },
    });
  },
);

test("operator, pairing, signed channels, replay and revocation", options, async (t) => {
  const p = await stage(t);
  assert.equal((await p.post("devices/offer", {}, "x".repeat(43))).status, 404);
  assert.equal((await fetch(p.origin + "/owner/devices/list")).status, 404);
  await assert.rejects(socket(p, api, "https://attacker.invalid"));
  const offer = await p.offer("Tablet");
  assert.ok(offer.expiresAt > Date.now());
  const claims = await Promise.allSettled([pair(p, offer), pair(p, offer)]);
  assert.equal(claims.filter((c) => c.status === "fulfilled").length, 1);
  const tablet = claims.find((c) => c.status === "fulfilled")!.value;
  assert.equal(tablet.device.name, "Tablet");
  await assert.rejects(pair(p, offer), /Unauthenticated/);
  const apiSocket = await socket(p);
  const proof = tablet.proof(await apiSocket.request("dispatcher/challenge"));
  await apiSocket.request("dispatcher/hello", proof);
  await assert.rejects(apiSocket.request("devices/offer"), /Method not found/);
  const replay = await socket(p, carry);
  await replay.request("dispatcher/challenge");
  await assert.rejects(replay.request("dispatcher/hello", proof), /Unauthenticated/);
  const attacker = await pair(p);
  const forged = await socket(p);
  const stolen = attacker.proof(await forged.request("dispatcher/challenge"));
  stolen.auth.deviceId = tablet.device.id;
  await assert.rejects(forged.request("dispatcher/hello", stolen), /Unauthenticated/);
  const malformed = await socket(p);
  const bad = tablet.proof(await malformed.request("dispatcher/challenge"));
  bad.auth.signature = "AAAAAAAAAAAAAA";
  await assert.rejects(malformed.request("dispatcher/hello", bad), /Unauthenticated/);
  const outdated = await socket(p);
  assert.equal((await outdated.rpc("dispatcher/hello", { protocol: 1 })).error?.code, -32061);
  const unsigned = await socket(p, carry);
  await assert.rejects(unsigned.request("hosts/open", { host: directory }), /Unauthenticated/);
  const active = await tablet.open(directory);
  const second = await pair(p);
  await p.operator("devices/revoke", { deviceId: tablet.device.id });
  assert.equal(await apiSocket.closed, 4000);
  assert.equal(await active.closed, 4000);
  await assert.rejects(tablet.connect(), /Unauthenticated/);
  assert.deepEqual(await second.catalog({ kind: "list" }), { kind: "list", threadIds: [] });
});

test(
  "only reserved authorities resolve, with a persistent directory and replay after restart",
  options,
  async (t) => {
    const p = await stage(t);
    const mac = await pair(p);
    const client = await mac.connect();
    assert.deepEqual(await client.request("hosts/list"), { hosts: [] });
    const { projects } = await client.request<{ projects: { id: string }[] }>("projects/list");
    assert.equal(projects.length, 1);
    assert.deepEqual(await client.request("projects/get", { project: projects[0].id }), {
      project: projects[0],
    });
    const unknown = "wt-d_" + "a".repeat(20);
    await assert.rejects(client.request("threads/resolve", { threadId: unknown }), /Unknown Thread/);
    await assert.rejects(mac.open(route(unknown)), /unavailable/);
    await assert.rejects(mac.open("homelab"), /unavailable/);
    const threadId = await mac.create();
    await assert.rejects(
      client.request("threads/resolve", { threadId, hostId: route(unknown) }),
      /Unknown Thread/,
    );
    assert.deepEqual(await client.request("threads/resolve", { threadId }), {
      threadId,
      hostId: route(threadId),
      runtimeVersion: 2,
    });
    const first = await mac.thread(threadId);
    const cursor = first.initial.head;
    first.close();
    client.close();
    await p.restart();
    assert.equal(await mac.create(), threadId);
    const restored = await mac.thread(threadId, cursor);
    assert.deepEqual(restored.initial.head, cursor);
    restored.ws.send("not-json");
    assert.equal(await restored.closed, 4002);
  },
);
