import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { follow } from "../turn";
import { publisher } from "./agent";

const target = { issue: "WVE-285", thread: "thread", turn: "turn" };
const identity = {
  viewer: { app: true, active: true, id: "app" },
  organization: { id: "org", urlKey: "workspace" },
  issue: { id: "issue", identifier: target.issue, archivedAt: null, team: { key: "WVE" } },
};

const start = { kind: "turnStarted", threadId: target.thread, turnId: target.turn, prompt: "SECRET" };
const tool = {
  kind: "update",
  notification: {
    sessionId: target.thread,
    update: { sessionUpdate: "tool_call", rawInput: "SECRET" },
  },
};
async function* journal(events: object[], threadId = target.thread) {
  for (const [i, event] of events.entries()) yield JSON.stringify({ seq: i + 1, threadId, event });
}

function fixture(lose?: "Start" | "Report") {
  const db = new Database(":memory:");
  const writes: object[] = [];
  let sessions = 0;
  const connect = (selection = target, account = identity) =>
    publisher(
      async (query, variables) => {
        if (query.includes("query Target")) return account;
        writes.push(variables);
        if (lose && query.includes("mutation " + lose)) throw Error();
        if (query.includes("mutation Start")) {
          return {
            agentSessionCreateOnIssue: { success: true, agentSession: { id: "s" + ++sessions } },
          };
        }
        return { agentActivityCreate: { success: true, agentActivity: { id: "a" + writes.length } } };
      },
      db,
      selection,
      "host",
      "workspace",
      "app",
    );
  return { connect, writes };
}

test("only fixed summaries leave Weave, even on replay", async () => {
  const { connect, writes } = fixture();
  const events = [
    start,
    { kind: "terminalOutput", data: "SECRET" },
    tool,
    tool,
    {
      kind: "update",
      notification: {
        sessionId: "thread",
        update: { sessionUpdate: "agent_message_chunk", content: "SECRET" },
      },
    },
    { kind: "turnEnded", error: "SECRET" },
  ];
  for (let i = 0; i < 2; i++) {
    await follow(target, journal(events), Promise.resolve(4), await connect());
  }
  expect(writes).toEqual([
    { input: { issueId: "issue" } },
    {
      input: {
        agentSessionId: "s1",
        content: { type: "thought", body: "Weave is following the selected turn." },
      },
    },
    {
      input: {
        agentSessionId: "s1",
        content: { type: "action", action: "Using tools", parameter: "Weave" },
      },
    },
    {
      input: {
        agentSessionId: "s1",
        content: { type: "error", body: "The turn failed or its thread closed." },
      },
    },
  ]);
});

test("wrong thread or turn cannot open a session", async () => {
  const { connect, writes } = fixture();
  for (const lines of [
    journal([start], "other"),
    journal([{ ...start, turnId: "later" }]),
    journal([]),
  ]) {
    await expect(follow(target, lines, Promise.resolve(0), await connect())).rejects.toThrow();
  }
  expect(writes).toHaveLength(0);
});

test("identity and destination checks precede any write", async () => {
  const { connect, writes } = fixture();
  for (const account of [
    { ...identity, viewer: { ...identity.viewer, app: false } },
    { ...identity, viewer: { ...identity.viewer, id: "other" } },
    { ...identity, organization: { ...identity.organization, urlKey: "other" } },
    { ...identity, issue: { ...identity.issue, team: { key: "OTHER" } } },
    { ...identity, issue: { ...identity.issue, identifier: "WVE-286" } },
  ])
    await expect(connect(target, account)).rejects.toThrow();
  expect(writes).toHaveLength(0);
});

test("a disconnect cannot complete work, waiting can resume, another turn gets a fresh session", async () => {
  const { connect, writes } = fixture();
  await expect(follow(target, journal([start]), Promise.resolve(3), await connect())).rejects.toThrow();
  expect(writes).toHaveLength(2);
  for (const code of [7, 7, 0])
    await follow(target, journal([start]), Promise.resolve(code), await connect());
  expect(writes).toHaveLength(4);
  expect(JSON.stringify(writes[2])).toContain("Waiting for your input in Weave.");
  expect(JSON.stringify(writes[3])).toContain("The turn finished.");
  const next = { ...target, turn: "next" };
  await follow(
    next,
    journal([{ ...start, turnId: next.turn }]),
    Promise.resolve(5),
    await connect(next),
  );
  expect(writes).toHaveLength(7);
  expect(JSON.stringify(writes[6])).toContain("s2");
  expect(JSON.stringify(writes[6])).toContain("cancelled");
});

for (const operation of ["Start", "Report"] as const) {
  test("a lost " + operation + " receipt blocks blind retries", async () => {
    const { connect, writes } = fixture(operation);
    for (let i = 0; i < 2; i++) {
      await expect(
        follow(target, journal([start]), Promise.resolve(0), await connect()),
      ).rejects.toThrow();
    }
    expect(writes).toHaveLength(operation === "Start" ? 1 : 2);
  });
}
