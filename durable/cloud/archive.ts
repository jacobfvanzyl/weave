// An owner can take a private, flat copy for PandoFS's independent verifier.
// No bucket URL, API key, object write, or path chosen by an app or Thread.
import { Buffer } from "node:buffer";
import { z } from "zod";

export const marker = "pandofs.private";
const revision = z.strictObject({
  revision: z.int().positive(),
  revisionId: z.string().regex(/^[a-f0-9]{64}$/),
});
export const flushInput = z.strictObject({ through: revision.optional() });
export const archiveStatus = z.strictObject({
  tree: z.string().regex(/^(?:working|p-[0-9a-f]{20})$/),
  head: revision.nullable(),
  archived: revision.nullable(),
  pendingObjects: z.int().nonnegative(),
  pendingBytes: z.int().nonnegative(),
  nextAt: z.int().nonnegative(),
  error: z.string().max(64).nullable(),
});
export const flushResult = archiveStatus.extend({ complete: z.boolean() });
export const archiveKey = z
  .string()
  .regex(
    /^(?:pandofs\.private|(?:private-v1-(?:blob|directory|history|intent)|private-v2-(?:stage|part|upload|file)|private-v3-(?:pack|index|receipt))-[0-9a-f]{64})$/,
  );
const part = 512 * 1024;
const version = z.string().min(1).max(256);
const object = z.strictObject({
  key: archiveKey,
  etag: version,
  size: z
    .int()
    .nonnegative()
    .max(8 * 1024 * 1024),
});
export const indexPage = z.strictObject({
  entries: z.array(object).max(128),
  cursor: z.string().min(1).max(8192).nullable(),
});
export const chunk = z.strictObject({ data: z.string().max(4 * Math.ceil(part / 3)) });
const request = z.union([
  z.strictObject({ cursor: indexPage.shape.cursor }),
  object.extend({ offset: z.int().nonnegative() }),
]);

export async function archive(bucket: R2Bucket, input: unknown, prefix = "") {
  const req = request.parse(input);
  if ("cursor" in req) {
    const r = await bucket.list({ limit: 128, prefix, delimiter: "/", cursor: req.cursor ?? undefined });
    if (
      r.delimitedPrefixes.some((k) => !!prefix || k !== "weave-projects/") ||
      r.objects.some((o) => !o.key.startsWith(prefix))
    )
      throw Error("Unexpected archive entry");
    return indexPage.parse({
      entries: r.objects.map(({ key, size, etag }) => ({ key: key.slice(prefix.length), size, etag })),
      cursor: r.truncated ? r.cursor : null,
    });
  }
  const { key, size, offset, etag } = req;
  if (offset > size || (size && offset === size)) throw Error("Invalid copy offset");
  const length = Math.min(part, size - offset);
  const value = await bucket.get(prefix + key, {
    onlyIf: { etagMatches: etag },
    ...(length && { range: { offset, length } }),
  });
  if (!value || !("body" in value) || value.etag !== etag || value.size !== size)
    throw Error("Changed during backup");
  const bytes = await value.arrayBuffer();
  if (bytes.byteLength !== length) throw Error("Incomplete object");
  return { data: Buffer.from(bytes).toString("base64") };
}
