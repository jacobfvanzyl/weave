import type { TestContext } from "node:test";
import type { View, Options } from "../native/types.ts";
import type { Body, Item, Rejection } from "../../protocol/thread/v2.ts";
import { randomBytes } from "node:crypto";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { local } from "../native/local.ts";
import { grant, connectedFixtures } from "../native/fixture.ts";

export const prompt = (text: string) => ({ kind: "submit", prompt: [{ kind: "text", text }] });
export async function open(
  t: TestContext,
  services: Options["services"] = connectedFixtures,
  model = grant(),
  instructions?: string,
  config?: Partial<Pick<Options, "standing" | "initialTemplate" | "resolveTemplate" | "resources" | "report">> & { owner?: boolean; threadId?: string; timeoutMs?: number },
) {
  const threadId = config?.threadId ?? "wt-" + randomBytes(16).toString("base64url");
  const frame = (body: unknown) => ({ protocol: "weave.thread.v2", threadId, body });
  const dir = await mkdtemp(join(tmpdir(), "native-"));
  let current: Awaited<ReturnType<typeof local>>, view: View, err: unknown;
  const frames: Body[] = [];
  async function restart() {
    await current?.dispose();
    frames.length = 0;
    view = {
      owner: config?.owner,
      send: (f) => frames.push(f.body),
      attach(value) {
        this.attached = value;
      },
    };
    current = await local(dir, {
      ...config,
      threadId,
      grant: model,
      instructions,
      services,
      background: (p) =>
        p.catch((e) => {
          err = e;
        }),
      broadcast: (f) => {
        if (view.attached) view.send(f);
      },
    });
    await send({ kind: "attach" });
  }
  const send = (b: unknown) => current.thread.receive(frame(b), view);
  t.after(async () => {
    await current?.dispose();
    await rm(dir, { recursive: true, force: true });
  });
  const events = () => frames.filter((f) => f.kind === "entry").map((f) => f.item);
  const wait = async <K extends Item["kind"]>(kind: K, n = 1) => {
    for (let i = 0; i < (config?.timeoutMs ?? 5000) / 10; i++) {
      if (err) throw err;
      const found = events().filter((e) => e.kind === kind);
      if (found.length >= n) return found[n - 1] as Extract<Item, { kind: K }>;
      await delay(10);
    }
    assert.fail(JSON.stringify(events()));
  };
  await restart();
  const latest = <K extends Body["kind"]>(kind: K) => {
    const f = frames.at(-1);
    assert.equal(f?.kind, kind);
    return f as Extract<Body, { kind: K }>;
  };
  const generation = latest("state").head.generation;
  async function command(
    key: string,
    turnId: string,
    action: unknown,
  ): Promise<{ kind: "accepted" | "rejected"; key: string; reason?: Rejection }> {
    await send({ kind: "command", generation, key, turnId, action });
    const receipt = frames.findLast((f) => "key" in f && f.key === key);
    assert.ok(receipt?.kind === "accepted" || receipt?.kind === "rejected");
    return receipt;
  }
  return {
    dir,
    frame,
    get thread() {
      return current.thread;
    },
    command,
    wait,
    events,
    frames,
    latest,
    send,
    restart,
    submit: (id: string, text: string) => command(id, id, prompt(text)),
  };
}
