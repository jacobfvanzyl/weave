// Only the adapter knows Linear's activity shapes, identity and delivery rules.
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Turn, Progress, Sink } from "../turn";

type Target = Turn & { issue: string };
const activities = {
  started: { type: "thought", body: "Weave is following the selected turn." },
  tools: { type: "action", action: "Using tools", parameter: "Weave" },
  waiting: { type: "thought", body: "Waiting for your input in Weave." },
  complete: { type: "response", body: "The turn finished. Review the result in Weave." },
  cancelled: { type: "response", body: "The turn was cancelled." },
  stopped: { type: "error", body: "The turn stopped before finishing." },
  failed: { type: "error", body: "The turn failed or its thread closed." },
} as const satisfies Record<Progress, object>;

export const preview: Sink = async (step) => console.log(JSON.stringify(activities[step]));

export function connect(target: Target, host: string, workspace: string, appId: string, token: string) {
  const state = process.env.XDG_STATE_HOME || join(homedir(), ".local/state");
  const dir = join(state, "weave/linear-monitor");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return publisher(
    linear(token),
    new Database(join(dir, "receipts.db")),
    target,
    host,
    workspace,
    appId,
  );
}

type Reply = {
  viewer?: { id: string; app: boolean; active: boolean };
  organization?: { id: string; urlKey: string };
  issue?: { id: string; identifier: string; archivedAt: string | null; team: { key: string } };
  agentSessionCreateOnIssue?: { success: boolean; agentSession: { id: string } };
  agentActivityCreate?: { success: boolean; agentActivity: { id: string } };
};
type Request = (query: string, variables: object) => Promise<Reply>;
function linear(token: string): Request {
  return async (query, variables) => {
    const response = await fetch("https://api.linear.app/graphql", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(8000),
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
    if (!response.ok) throw Error();
    const { errors, data } = (await response.json()) as { errors?: unknown[]; data?: Reply };
    if (errors?.length || !data) throw Error();
    return data;
  };
}

export async function publisher(
  request: Request,
  db: Database,
  target: Target,
  host: string,
  workspace: string,
  appId: string,
): Promise<Sink> {
  const { viewer, organization, issue } = await request(
    `query Target($id: String!) {
      viewer { id app active } organization { id urlKey }
      issue(id: $id) { id identifier archivedAt team { key } }
    }`,
    { id: target.issue },
  );
  if (
    !viewer?.app ||
    !viewer.active ||
    viewer.id !== appId ||
    organization?.urlKey !== workspace ||
    !organization.id ||
    !issue?.id ||
    issue.archivedAt ||
    issue.identifier !== target.issue ||
    issue.team.key !== target.issue.split("-")[0]
  )
    throw Error();

  const key = JSON.stringify([organization.id, appId, issue.id, host, target.thread, target.turn]);
  db.exec(
    "CREATE TABLE IF NOT EXISTS receipts (binding TEXT, step TEXT, id TEXT, PRIMARY KEY(binding, step))",
  );
  // Reserve before sending. A crash or lost response leaves a NULL receipt.
  // Never blindly retry a write, especially session creation (no client ID).
  async function once(step: string, write: () => Promise<string>) {
    const { changes } = db.run("INSERT OR IGNORE INTO receipts VALUES (?, ?, NULL)", [key, step]);
    if (!changes) {
      const row = db.query("SELECT id FROM receipts WHERE binding=? AND step=?").get(key, step) as {
        id: string | null;
      };
      if (!row.id) throw Error();
      return row.id;
    }
    const id = await write();
    if (typeof id !== "string" || !id) throw Error();
    db.run("UPDATE receipts SET id=? WHERE binding=? AND step=?", [id, key, step]);
    return id;
  }
  return async (step) => {
    const content = activities[step];
    const agentSessionId = await once("session", async () => {
      const { agentSessionCreateOnIssue: result } = await request(
        `mutation Start($input: AgentSessionCreateOnIssue!) {
          agentSessionCreateOnIssue(input: $input) { success agentSession { id } }
        }`,
        { input: { issueId: issue.id } },
      );
      if (!result?.success) throw Error();
      return result.agentSession.id;
    });
    await once(step, async () => {
      const { agentActivityCreate: result } = await request(
        `mutation Report($input: AgentActivityCreateInput!) {
          agentActivityCreate(input: $input) { success agentActivity { id } }
        }`,
        { input: { agentSessionId, content } },
      );
      if (!result?.success) throw Error();
      return result.agentActivity.id;
    });
  };
}
