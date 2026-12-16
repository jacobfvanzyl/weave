import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { TreeClient } from "@pandofs/contracts/sdk";
import { storeSpec, type Repository } from "./repository.ts";

export type Access = { prefix: string; writable: boolean; expiresAt: number };

// Owner-only control channel. No service token, bucket or repository path
// goes into a Thread operation. Closing the owner revokes outstanding grants.
export function serveFiles(
  mode: "--unencrypted-dev",
  repository: Repository,
  binary: string,
  supervisor: string,
  select: (project: string, tree: string) => string,
) {
  if (mode !== "--unencrypted-dev" || !isAbsolute(binary) || !isAbsolute(supervisor))
    throw Error("Expected a development backend");
  const service = fileURLToPath(new URL("./authority.mjs", import.meta.url));
  const child = spawn("bun", ["--no-env-file", service, mode, binary, storeSpec(repository), supervisor], {
    env: { PATH: process.env.PATH },
    stdio: ["pipe", "pipe", "ignore"],
  });
  const input = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  child.stdin.on("error", () => child.kill());
  child.once("error", () => child.stdin.destroy());
  const closed = new Promise<boolean>((resolve) => child.once("close", (code) => resolve(code === 0)));
  let tail = Promise.resolve(),
    closing: Promise<void> | undefined;
  function request(body: object) {
    if (closing) throw Error("File authority closed");
    const result = tail.then(async () => {
      child.stdin.write(JSON.stringify(body) + "\n");
      const next = await input.next();
      if (next.done) throw Error("File authority unavailable");
      const reply = JSON.parse(next.value);
      if (reply.refused) throw Error("File grant refused");
      return reply;
    });
    tail = result.then(
      () => {},
      () => {},
    );
    return result;
  }
  return {
    async issue(project: string, tree: string, { prefix, writable, expiresAt }: Access) {
      const id = randomUUID();
      const { url, token } = await request({
        action: "issue",
        id,
        tree: select(project, tree),
        prefix,
        writable,
        expiresAt,
      });
      const client = TreeClient.loopback(new URL(url), tree, token);
      let revoked: Promise<void> | undefined;
      return {
        id,
        client,
        writable,
        revoke() {
          return (revoked ??= request({ action: "revoke", id }).then((reply) => {
            if (!reply.revoked) throw Error("File grant revocation unconfirmed");
          }));
        },
      };
    },
    close() {
      return (closing ??= tail.then(async () => {
        child.stdin.end();
        if (!(await closed)) throw Error("File authority shutdown unconfirmed");
      }));
    },
  };
}
