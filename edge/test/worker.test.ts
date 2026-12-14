import { exports } from "cloudflare:workers";
import { evictDurableObject, reset, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { Aes256Gcm, CipherSuite, DhkemP256HkdfSha256, HkdfSha256 } from "@hpke/core";
import { beforeEach, expect, it } from "vitest";
import { decode, encode, utf8 } from "../src/receipt";

beforeEach(async () => reset());

const origin = "https://example.test";
const route = "a".repeat(40);
const version = "f".repeat(20);
const routes = [{ route, version }];
const url = origin + "/hooks/" + route;
const headers = { "x-github-delivery": "test-delivery", "x-hub-signature-256": "sha256=fixture" };
const raw = ' { "label": "not a prompt 🧶" }\r\n';
const post = (body = raw) => exports.default.fetch(url, { method: "POST", body, headers });
const suite = new CipherSuite({
  kem: new DhkemP256HkdfSha256(),
  kdf: new HkdfSha256(),
  aead: new Aes256Gcm(),
});

async function open() {
  const result = await exports.default.fetch(origin + "/v1/collect", { headers: { Upgrade: "websocket" } });
  const ws = result.webSocket!;
  const messages: string[] = [];
  const waiters: ((raw: string) => void)[] = [];
  function receive(text: string) {
    const waiter = waiters.shift();
    if (waiter) waiter(text);
    else messages.push(text);
  }
  ws.addEventListener("message", (e) => receive(e.data as string));
  ws.addEventListener("close", (e) => receive(JSON.stringify({ type: "closed", code: e.code })));
  ws.accept();
  async function next() {
    for (;;) {
      const data = JSON.parse(messages.shift() ?? (await new Promise<string>((r) => waiters.push(r))));
      if (data.type !== "available") return data;
    }
  }
  const send = (data: unknown) => ws.send(JSON.stringify(data));
  const pull = (acks: unknown[] = [], published = routes) => {
    send({ type: "pull", routes: published, acks });
    return next();
  };
  const challenge = await next();
  expect(challenge.type).toBe("challenge");
  return { ws, send, next, pull, nonce: challenge.nonce };
}

async function identity() {
  const signing = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const keys = await suite.kem.generateKeyPair();
  const hmac = await crypto.subtle.importKey(
    "raw",
    utf8("fixture-".repeat(8)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return {
    keys,
    async auth(nonce: string) {
      const publicKey = encode((await crypto.subtle.exportKey("raw", signing.publicKey)) as ArrayBuffer);
      const recipient = encode(await suite.kem.serializePublicKey(keys.publicKey));
      const msg = utf8(["weave-edge-v1", nonce, publicKey, recipient].join("\n"));
      const signature = encode(
        await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signing.privateKey, msg),
      );
      return {
        type: "auth",
        signing: publicKey,
        recipient,
        signature,
        proof: encode(await crypto.subtle.sign("HMAC", hmac, msg)),
      };
    },
  };
}

it("exposes only explicit routes and stores nothing for malformed requests", async () => {
  expect((await exports.default.fetch(origin + "/private")).status).toBe(404);
  expect((await exports.default.fetch(url.replace("https:", "http:"))).status).toBe(400);
  expect((await exports.default.fetch(url)).status).toBe(405);
  expect((await post()).status).toBe(404);
  expect((await exports.default.fetch(url + "?credentials")).status).toBe(400);
});

it("acknowledges a client closing the socket before authentication", async () => {
  const client = await open();
  client.ws.close(1000, "done");
  expect(await client.next()).toEqual({ type: "closed", code: 1000 });
});

it("pins the keys, seals exact bytes, survives eviction and requires an acknowledgement", async () => {
  const stub = exports.Mailbox.getByName("dispatcher");
  const user = await identity();
  const a = await open();
  const first = await user.auth(a.nonce);
  a.send(first);
  expect(await a.next()).toEqual({ type: "ready" });
  expect((await a.pull()).items).toEqual([]);

  const replay = await open();
  replay.send(first);
  expect(await replay.next()).toMatchObject({ type: "closed", code: 1008 });
  const other = await open();
  other.send(await (await identity()).auth(other.nonce));
  expect((await other.next()).code).toBe(1008);

  expect((await post("x".repeat(204801))).status).toBe(413);
  expect((await exports.default.fetch(url, { method: "POST", body: raw })).status).toBe(400);
  expect((await post()).status).toBe(202);
  const saved = await runInDurableObject(stub, (_, ctx) => ctx.storage.sql.exec("SELECT * FROM queue").one());
  expect(JSON.stringify(saved)).not.toContain("prompt");
  expect(JSON.stringify(saved)).not.toContain("test-delivery");
  const {
    items: [item],
  } = await a.pull();
  const aad = utf8([item.id, route, version, item.received].join("\n"));
  const options = {
    recipientKey: user.keys.privateKey,
    enc: decode(item.enc),
    info: utf8("weave-edge-receipt-v1"),
  };
  const plain = new TextDecoder().decode(await suite.open(options, decode(item.ciphertext), aad));
  expect(plain.slice(plain.indexOf("\n") + 1)).toEqual(raw);
  expect(JSON.parse(plain.split("\n")[0])).toEqual(headers);
  await expect(suite.open(options, decode(item.ciphertext), utf8("changed"))).rejects.toThrow();

  a.ws.close(1000);
  expect(await a.next()).toEqual({ type: "closed", code: 1000 });
  await evictDurableObject(stub);
  const b = await open();
  b.send(await user.auth(b.nonce));
  expect((await b.next()).type).toBe("ready");
  expect((await b.pull()).items).toEqual([item]);
  const retry = await b.pull([{ id: item.id, result: "retry" }]);
  expect(retry.items).toEqual([]);
  expect(retry.stats).toMatchObject({ retries: 1, pending: 1 });
  await runInDurableObject(stub, (_, ctx) => {
    ctx.storage.sql.exec("UPDATE queue SET ready=0");
  });
  expect((await b.pull()).items).toEqual([item]);
  const empty = await b.pull([{ id: item.id, result: "accepted" }]);
  expect(empty.stats.pending).toBe(0);
  expect((await post()).status).toBe(202);
  await runInDurableObject(stub, (_, ctx) => {
    ctx.storage.sql.exec("UPDATE queue SET received=?", Date.now() - 72 * 3600_000);
  });
  expect(await runDurableObjectAlarm(stub)).toBe(true);
  expect((await b.pull()).stats).toMatchObject({ pending: 0, bytes: 0, expired: 1 });
  expect((await post()).status).toBe(202);
  await runInDurableObject(stub, (_, ctx) => {
    ctx.storage.sql.exec("UPDATE totals SET bytes=67108864");
  });
  expect((await post()).status).toBe(429);
  await runInDurableObject(stub, (_, ctx) => {
    ctx.storage.sql.exec("UPDATE totals SET bytes=(SELECT sum(bytes) FROM queue)");
  });
  const full = await b.pull();
  expect(full.stats.overloaded).toBe(1);
  const rejected = await b.pull([{ id: full.items[0].id, result: "rejected" }], []);
  expect(rejected.stats).toMatchObject({ pending: 0, bytes: 0, rejected: 1 });
  expect((await post()).status).toBe(404);
  b.send({ type: "revoke" });
  expect((await b.next()).type).toBe("revoked");
  const duplicate = await open();
  duplicate.send(await user.auth(duplicate.nonce));
  expect((await duplicate.next()).type).toBe("revoked");
  const reused = await open();
  reused.send(await (await identity()).auth(reused.nonce));
  expect((await reused.next()).code).toBe(1008);
});

it("limits each batch and keeps every receipt if an acknowledgement is invalid", async () => {
  const user = await identity();
  const session = async () => {
    const connection = await open();
    connection.send(await user.auth(connection.nonce));
    expect(await connection.next()).toEqual({ type: "ready" });
    return connection;
  };
  const a = await session();
  await a.pull();
  for (let i = 0; i < 9; i++) expect((await post()).status).toBe(202);
  const first = await a.pull();
  expect(first.items).toHaveLength(8);
  expect(first.stats.pending).toBe(9);
  const acks = first.items.map(({ id }: { id: string }) => ({ id, result: "accepted" }));
  expect(await a.pull([...acks.slice(0, 7), acks[0]])).toMatchObject({ type: "closed", code: 1008 });

  const b = await session();
  const redelivered = await b.pull();
  expect(redelivered.items).toEqual(first.items);
  expect(redelivered.stats).toEqual(first.stats);
  const last = await b.pull(acks);
  expect(last.items).toHaveLength(1);
  expect(last.stats.pending).toBe(1);
  expect(last.stats.bytes).toBeGreaterThan(0);
  const empty = await b.pull([{ id: last.items[0].id, result: "accepted" }]);
  expect(empty.stats).toMatchObject({ pending: 0, bytes: 0 });
  b.ws.close(1000);
});
