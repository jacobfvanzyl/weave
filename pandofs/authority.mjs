// Private Bun child. Grants travel only over its owner's pipes. The loopback
// HTTP endpoint exposes PandoFS data operations and no administration.
import { createInterface } from "node:readline";
import { DevelopmentGrants, NativeBackend, TreeService, listen } from "./dist/development.mjs";
const [mode, binary, spec] = Bun.argv.slice(2);
if (mode !== "--unencrypted-dev" || !binary || !spec) throw Error("Expected a development repository");
const store = spec.startsWith("/") ? { local: spec } : JSON.parse(spec);
const grants = new DevelopmentGrants();
const server = listen(new TreeService(new NativeBackend(binary, store, mode), grants));
const read = ["head", "changes", "stat", "read", "browse", "glob", "search"];
const write = [...read, "patch", "rename", "delete"];
const active = new Map();
function reply(value) {
  process.stdout.write(JSON.stringify(value) + "\n");
}
for await (const line of createInterface({ input: process.stdin })) {
  try {
    const { action, id, tree, prefix, writable, expiresAt } = JSON.parse(line);
    if (action === "issue" && !active.has(id) && typeof writable === "boolean") {
      const token = grants.issue({ tree, prefix, expiresAt, permissions: writable ? write : read });
      active.set(id, token);
      reply({ url: server.url, token });
    } else if (action === "revoke" && active.has(id)) {
      await grants.revoke(active.get(id));
      active.delete(id);
      reply({ revoked: true });
    } else {
      reply({ refused: true });
    }
  } catch {
    reply({ refused: true });
  }
}
await Promise.all(Array.from(active.values(), (token) => grants.revoke(token)));
await server.stop(true);
