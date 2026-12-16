// Private Bun child. Grants travel only over its owner's pipes. The loopback
// HTTP endpoint exposes PandoFS data operations and no administration.
import { createInterface } from "node:readline";
import { invoke } from "./helper.ts";
import { privatePath } from "./paths.ts";
import { DevelopmentGrants, Failure, NativeBackend, TreeService, listen } from "./dist/development.mjs";
const [mode, binary, spec, supervisor] = Bun.argv.slice(2);
if (mode !== "--unencrypted-dev" || !binary || !spec || !supervisor)
  throw Error("Expected a development repository");
const store = spec.startsWith("/") ? { local: spec } : JSON.parse(spec);
// Enforce the same policy at the authority, even for direct SDK callers.
// DevelopmentGrants.publish reauthorizes immediately before admitting a write.
class ProjectGrants extends DevelopmentGrants {
  authorize(token, request) {
    super.authorize(token, request);
    if (
      ("path" in request && privatePath(request.path)) ||
      (request.kind === "rename" && privatePath(request.to))
    )
      throw new Failure("forbidden");
  }
}
// A directory rename may move a reviewed generated directory under an
// unreviewed name. Validate the immutable candidate before admission.
// TreeService still rechecks the grant and expected parent at publication.
class ProjectBackend extends NativeBackend {
  async execute(tree, request) {
    const result = await super.execute(tree, request);
    if (request.kind === "stage") {
      const allowed = await invoke(
        supervisor,
        [mode, spec],
        { action: "allowed", tree, root: result.root },
        "Manifest unavailable",
      ).catch(() => {
        throw new Failure("unavailable");
      });
      if (allowed !== true) throw new Failure("forbidden");
    }
    return result;
  }
}
const grants = new ProjectGrants();
const server = listen(new TreeService(new ProjectBackend(binary, store, mode), grants));
const read = ["head", "changes", "stat", "read", "browse", "glob", "search"];
const write = [...read, "patch", "rename", "delete"];
const active = new Map();
function reply(value) {
  process.stdout.write(JSON.stringify(value) + "\n");
}
for await (const line of createInterface({ input: process.stdin })) {
  try {
    const { action, id, tree, prefix, writable, expiresAt } = JSON.parse(line);
    if (action === "issue" && !active.has(id) && typeof writable === "boolean" && !privatePath(prefix)) {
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
