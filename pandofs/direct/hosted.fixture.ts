// Test authority for the separately packaged CLI and MCP. The daemon
// creates one synthetic repository in memory. No file grants leave it.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { privateRepository } from "@pandofs/contracts/private";
import type { Repositories } from "./hosted.ts";
import { Objects } from "./objects.test-support.ts";

export async function repositories(): Promise<Repositories> {
  const tree = "isolated";
  const repository = privateRepository({ tree, bucket: new Objects(), stagingScope: "test" });
  const pin = await repository.initialize({
    operation: "genesis",
    files: [{ path: "source", bytes: Buffer.from("before"), executable: false }],
  });
  writeFileSync(join(process.env.COMPUTE_HOME!, "fixture-pin"), JSON.stringify({ tree, ...pin }), {
    mode: 0o600,
    flag: "wx",
  });
  return new Map([[tree, { tree, repository, authorize: () => true }]]);
}
