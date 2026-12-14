// WVE-285. No tracker profile or personal API key is used.
import { parseArgs } from "node:util";
import { localHost, observe } from "../turn";
import { connect, preview } from "./agent";

async function main() {
  const {
    values: { thread, turn, issue, workspace, app, publish },
  } = parseArgs({
    options: {
      thread: { type: "string" },
      turn: { type: "string" },
      issue: { type: "string" },
      workspace: { type: "string" },
      app: { type: "string" },
      publish: { type: "boolean" },
    },
  });
  if (
    !thread ||
    !turn ||
    !issue ||
    !/^[A-Z][A-Z0-9]*-[1-9]\d*$/.test(issue) ||
    (publish && (!workspace || !app || process.stdin.isTTY))
  ) {
    console.error(
      "Usage: bun integrations/linear/monitor.ts --thread ID --turn ID --issue WVE-N [--publish --workspace SLUG --app APP_USER_ID < token]",
    );
    return 2;
  }
  const target = { thread, turn, issue };
  let send = preview;
  if (publish && workspace && app) {
    const token = (await Bun.stdin.text()).trim();
    if (!token || /\s/.test(token)) throw Error();
    send = await connect(target, localHost(), workspace, app, token);
  }
  return observe({ thread, turn }, send);
}

if (import.meta.main) {
  process.exitCode = await main().catch(() => {
    console.error(
      "Monitoring stopped without a confirmed result. Check the Host and reconcile any pending Linear writes before retrying.",
    );
    return 1;
  });
}
