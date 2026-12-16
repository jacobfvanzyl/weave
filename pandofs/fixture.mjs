// Only the synthetic test authority gets a repository path. Return the
// short-lived scoped grant once, through a private pipe to the Node test.
import { DevelopmentGrants, NativeBackend, TreeService, listen } from "./dist/development.mjs";
import { resolve } from "node:path";
const [mode, repo, tree, prefix = ""] = Bun.argv.slice(2);
if (mode !== "--unencrypted-dev" || !repo || !tree) throw Error("Expected development fixture");
const grants = new DevelopmentGrants();
const token = grants.issue({
  tree,
  prefix,
  permissions: ["head", "changes", "stat", "read", "patch", "browse", "glob", "search", "rename", "delete"],
  expiresAt: Date.now() + 120000,
});
const server = listen(
  new TreeService(
    new NativeBackend(resolve("target/debug/examples/tree_backend"), { local: repo }, mode),
    grants,
  ),
);
process.stdout.write(JSON.stringify({ url: server.url, token }) + "\n");
