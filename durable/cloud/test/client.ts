import assert from "node:assert/strict";
import { once, on } from "node:events";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { WebSocket } from "ws";
import { api, carry, directory, route } from "../transport.ts";
import type { Pilot } from "./runtime.ts";
import type { Challenge, Device } from "../devices.ts";
import type { Body, Cursor, DirectoryReply, DirectoryRequest, Frame } from "../../../protocol/thread/v2.ts";

const client = { name: "tablet", version: "1" };
const hello = <T>(auth: T) => ({ protocol: 2, client, auth });

type Result<T> = { result: T; error?: { code: number; message: string } };
type Hello = { id: string; device: Device; features: string[] };

export async function socket(p: Pilot, protocol = api, origin = "capacitor://localhost") {
  const ws = new WebSocket(p.url, protocol, { origin });
  await once(ws, "open");
  const messages = on(ws, "message", { close: ["close"] });
  const send = (data: unknown) => ws.send(JSON.stringify(data));
  const closed = once(ws, "close").then(([code]) => code);
  let id = 0;
  async function next<T>(): Promise<T> {
    const value = await messages.next();
    if (value.done) throw Error("Socket closed " + (await closed));
    return JSON.parse(value.value[0].toString());
  }
  async function rpc<T>(method: string, params: unknown = {}) {
    send({ jsonrpc: "2.0", id: ++id, method, params });
    const result = await next<Result<T> & { id: number }>();
    assert.equal(result.id, id);
    return result;
  }
  async function request<T>(method: string, params: unknown = {}) {
    const { result, error } = await rpc<T>(method, params);
    if (error) throw Error(`${method} ${error.message} (${error.code})`);
    return result;
  }
  return { ws, send, next, closed, rpc, request, close: () => ws.close() };
}

export async function pair(p: Pilot, offer?: Awaited<ReturnType<Pilot["offer"]>>) {
  const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const publicKey = keys.publicKey.export({ format: "jwk" });
  const { code } = offer ?? (await p.offer());
  const first = await socket(p);
  const paired = await first.request<Hello>(
    "dispatcher/hello",
    hello({
      method: "pair",
      code,
      device: { name: client.name, publicKey },
    }),
  );
  first.close();
  function proof(c: Challenge) {
    assert.equal(c.dispatcherId, paired.id);
    const deviceId = paired.device.id;
    const data = ["weave-dispatcher-auth/1", c.dispatcherId, deviceId, c.nonce].join(" ");
    const signature = sign("sha256", Buffer.from(data), keys.privateKey).toString("base64url");
    return hello({ method: "device", deviceId, signature });
  }
  function projectHeaders(body: string | Uint8Array) {
    const device = paired.device.id,
      time = Date.now(),
      nonce = randomBytes(16).toString("base64url");
    const digest = createHash("sha256").update(body).digest("hex");
    const text = [
      "weave-project/1",
      paired.id,
      device,
      time,
      nonce,
      "POST",
      p.origin + "/project/files",
      digest,
    ].join(" ");
    const signature = sign("sha256", Buffer.from(text), keys.privateKey).toString("base64url");
    return new Headers({
      "Content-Type": "application/json",
      "X-Weave-Content": digest,
      Authorization: "WeaveProject " + [device, time, nonce, signature].join("."),
    });
  }
  function downloadHeaders(
    path: string,
    revision?: string,
    resume?: { offset: number; id: string },
    time = Date.now(),
    project?: string,
  ) {
    const nonce = randomBytes(16).toString("base64url");
    const encoded = Buffer.from(path).toString("base64url");
    const headers = new Headers({ "X-Weave-Path": encoded });
    if (revision) headers.set("X-Weave-Revision", revision);
    if (project) headers.set("X-Weave-Project", project);
    if (resume) {
      headers.set("Range", "bytes=" + resume.offset + "-");
      headers.set("If-Match", '"' + resume.id + '"');
    }
    const device = paired.device.id;
    const text = [
      "weave-file/1",
      paired.id,
      device,
      time,
      nonce,
      "GET",
      p.origin + "/tree/file",
      encoded,
      revision ?? "-",
      headers.get("Range") ?? "-",
      headers.get("If-Match") ?? "-",
      ...(project ? [project] : []),
    ].join(" ");
    const signature = sign("sha256", Buffer.from(text), keys.privateKey).toString("base64url");
    headers.set("Authorization", "WeaveFile " + [device, time, nonce, signature].join("."));
    return headers;
  }
  async function connect(protocol = api) {
    const s = await socket(p, protocol);
    const active = await s.request<Hello>("dispatcher/hello", proof(await s.request("dispatcher/challenge")));
    assert.deepEqual(active.device, paired.device);
    return s;
  }
  async function open(host: string) {
    const s = await connect(carry);
    const dest = await s.request<{ hostId: string }>("hosts/open", { host, stream: "host" });
    assert.equal(dest.hostId, host);
    return s;
  }
  async function catalog(input: DirectoryRequest) {
    const s = await open(directory);
    try {
      s.send(input);
      return await s.next<DirectoryReply>();
    } finally {
      s.close();
    }
  }
  async function create(key = "personal") {
    const row = await catalog({ kind: "create", key });
    assert.equal(row.kind, "created");
    return row.threadId;
  }
  async function thread(threadId: string, after?: Cursor) {
    const s = await open(route(threadId));
    const log: Body[] = [];
    const send = (body: Body) => s.send({ protocol: "weave.thread.v2", threadId, body });
    async function until<K extends Body["kind"]>(
      kind: K,
      test: (v: Extract<Body, { kind: K }>) => boolean = () => true,
    ) {
      for (;;) {
        const f = await s.next<Frame>();
        assert.equal(f.threadId, threadId);
        assert.equal(f.protocol, "weave.thread.v2");
        log.push(f.body);
        const body = f.body as Extract<Body, { kind: K }>;
        if (f.body.kind === kind && test(body)) return body;
      }
    }
    send({ kind: "attach", after });
    const initial = await until("state");
    const generation = initial.head.generation;
    const submit = async (key: string, text: string) => {
      send({
        kind: "command",
        generation,
        key,
        turnId: key,
        action: { kind: "submit", prompt: [{ kind: "text", text }] },
      });
      return until("accepted", (receipt) => receipt.key === key);
    };
    return { ...s, send, initial, until, log, generation, submit };
  }
  return { ...paired, proof, projectHeaders, downloadHeaders, connect, open, catalog, create, thread };
}
