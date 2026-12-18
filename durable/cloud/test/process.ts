import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import type { ProcessAction, ProcessInfo } from "../../../protocol/thread/v2.ts";
import type { sprites } from "./sprites.ts";
import type { pair } from "./client.ts";

type Owner = Awaited<ReturnType<typeof pair>>;
export function control(device: Owner) {
  const action = async (action: ProcessAction) => {
    const reply = await device.catalog({ kind: "process", action });
    assert.equal(reply.kind, "process", JSON.stringify(reply));
    return reply.result;
  };
  async function plan(command: string, key = "run") {
    const proposal = await action({ kind: "plan", key, command });
    assert.equal(proposal.kind, "plan");
    return proposal;
  }
  async function until(id: string, predicate: (p: ProcessInfo) => boolean, timeout = 12000) {
    const end = Date.now() + timeout;
    for (;;) {
      const result = await action({ kind: "inspect", id });
      assert.equal(result.kind, "status");
      if (predicate(result.process)) return result.process;
      if (Date.now() >= end) throw Error(JSON.stringify(result));
      await delay(130);
    }
  }
  return { action, plan, until };
}

type Simulator = Awaited<ReturnType<typeof sprites>>;
export async function edit({ usage }: Simulator, device: Owner, id: string) {
  const write = await device.thread(id);
  let first = true;
  usage.reply = () => {
    if (!first) return "Done.";
    first = false;
    return {
      call_id: "edit",
      name: "weave_edit",
      arguments: JSON.stringify({ path: "notes", text: "newer\n" }),
    };
  };
  await write.submit("change", "Replace notes");
  const { pending } = await write.until("state", (s) => !!s.pending);
  write.send({
    kind: "command",
    generation: write.generation,
    key: "ok",
    turnId: "change",
    action: { kind: "answer", requestId: pending!, answer: { kind: "decision", allow: true } },
  });
  await write.until("entry", (e) => e.item.kind === "turnEnded");
  write.close();
}
