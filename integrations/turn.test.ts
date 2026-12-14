import { expect, test } from "bun:test";
import { follow, type Progress } from "./turn";

const target = { thread: "thread", turn: "turn" };

async function* sample() {
  const start = { kind: "turnStarted", threadId: "thread", turnId: "turn", prompt: "private" };
  const tool = (sessionId: string) => ({
    kind: "update",
    notification: {
      sessionId,
      update: { sessionUpdate: "tool_call", title: "private" },
    },
  });
  for (const [seq, event] of [
    [1, start],
    [1, start],
    [2, tool("child")],
    [3, { kind: "terminalOutput", data: "private" }],
  ] as const) {
    yield JSON.stringify({ threadId: "thread", seq, event });
  }
}

test("a local sink sees only the selected turn's progress", async () => {
  const steps: Progress[] = [];
  const exit = await follow(target, sample(), Promise.resolve(6), async (step) => {
    steps.push(step);
  });
  expect(steps).toEqual(["started", "stopped"]);
  expect(exit).toBe(6);
});

test("observer failure cannot announce an outcome", async () => {
  const steps: Progress[] = [];
  await expect(
    follow(target, sample(), Promise.resolve(0), async (step) => {
      steps.push(step);
      throw Error();
    }),
  ).rejects.toThrow();
  expect(steps).toEqual(["started"]);
});
