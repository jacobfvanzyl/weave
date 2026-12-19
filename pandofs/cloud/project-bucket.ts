// Give PandoFS the private bucket interface scoped to exactly one repository.
// The original tree retains its flat keys and creation contract.
import type { PrivateBucket } from "@pandofs/contracts/private";
import { original, projectId } from "../../durable/cloud/projects.ts";

export function projectPrefix(id: string): string {
  return id === original ? "" : "weave-projects/" + projectId.parse(id) + "/tree/";
}

export function projectBucket(bucket: R2Bucket, id: string): PrivateBucket {
  if (id === original) return bucket;
  const prefix = projectPrefix(id);
  return {
    get: (key) => bucket.get(prefix + key),
    put: (key, bytes, options) => bucket.put(prefix + key, bytes, options),
    list: ({ limit }) => bucket.list({ prefix, limit }),
  };
}
