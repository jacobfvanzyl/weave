// Local owner CLI. The token is never a command-line argument or printed.
import { openSync, closeSync, readFileSync, writeFileSync, fsyncSync, statSync } from "node:fs";
import { ownerRequest } from "./owner.ts";
import { z } from "zod";

const [home, kind, target, revision, option, ...extra] = process.argv.slice(2);
function read() {
  const f = statSync(target);
  if (!f.isFile() || f.size > 1024 * 1024) throw Error();
  return JSON.parse(readFileSync(target, "utf8"));
}
async function main() {
  if (!home || !target || extra.length) throw Error();
  if (kind === "preview" && !revision) return ownerRequest(home, { kind, proposal: read() });
  if (kind === "inspect" && !revision) return ownerRequest(home, { kind, id: target });
  if (kind === "disable" && !option)
    return ownerRequest(home, { kind, id: target, version: Number(revision) });
  if (kind === "uninstall")
    return ownerRequest(home, { kind, id: target, version: Number(revision), retention: option });
  if (kind !== "install" || !revision || !option) throw Error();
  const proposal = read();
  const fd = openSync(option, "wx", 0o600);
  try {
    const response = await ownerRequest(home, { kind, proposal, approval: revision });
    const { id, version, token } = z
      .strictObject({ id: z.string(), version: z.int(), token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) })
      .parse(response);
    writeFileSync(fd, token + "\n");
    fsyncSync(fd);
    return { id, version };
  } finally {
    closeSync(fd);
  }
}
process.umask(0o077);
try {
  const result = await main();
  // Keep untrusted instructions in quoted JSON on the operator's terminal.
  console.log(
    JSON.stringify(result, null, 2).replace(
      /[\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g,
      (s) => "\\u" + s.charCodeAt(0).toString(16).padStart(4, "0"),
    ),
  );
} catch {
  console.error(
    "Application request unavailable. Check the proposal, owner permissions and current installation with inspect before retrying. See platform/README.md.",
  );
  process.exitCode = 1;
}
