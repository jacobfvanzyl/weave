// Preview the exact empty genesis without reserving storage. PandoFS
// constructs its own revision ID. A read never creates an R2 or SQLite
// repository. This is only reachable for an explicit, unmaterialized
// reservation. Missing or corrupt storage for a real tree is an error.
import { privateRepository, type PrivateBucket } from "@pandofs/contracts/private";
import { TreeClient, type Transport } from "@pandofs/contracts/sdk";
import { allowed } from "./path.ts";

export const genesis = "weave-empty-v1";
export function options(tree: string) {
  return {
    tree,
    allowPath: allowed,
    stagingScope: tree === "working" ? "personal-working-v1" : "project-v1-" + tree,
  };
}
async function preview(tree: string) {
  const objects = new Map<string, { etag: string; value: Uint8Array }>();
  const bucket: PrivateBucket = {
    async get(key) {
      const obj = objects.get(key);
      if (!obj) return null;
      return {
        etag: obj.etag,
        size: obj.value.length,
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(obj.value.slice());
            controller.close();
          },
        }),
      };
    },
    async put(key, value, { onlyIf }) {
      const old = objects.get(key);
      if (onlyIf.has("if-none-match") && old) return null;
      if (onlyIf.has("if-match") && onlyIf.get("if-match")?.replaceAll('"', "") !== old?.etag) return null;
      if (objects.size > 32 || value.length > 65536) throw Error("Unexpected preview data");
      const etag = crypto.randomUUID().replaceAll("-", "");
      objects.set(key, { etag, value: value.slice() });
      return { etag };
    },
    async list() {
      return { objects: [...objects.keys()], truncated: false };
    },
  };
  const repo = privateRepository({ ...options(tree), bucket });
  await repo.initialize({ operation: genesis, files: [] });
  return repo;
}

export function threadClient(tree: string, selected: (write: boolean) => Promise<boolean>, send: Transport) {
  let virtual: ReturnType<typeof preview> | undefined;
  let materialized = false;
  return new TreeClient(tree, async (input) => {
    const write = "operation" in input;
    if (!materialized) materialized = await selected(write);
    if (materialized) return send(input);
    if (write) throw Error("Tree creation unavailable");
    virtual ??= preview(tree);
    return (await virtual).request(input);
  });
}
