// Validate the caller's entire request at the device boundary. This is the
// only projection paired clients can use. No bucket or backing object access.
import { z } from "zod";
import type { TreeAction } from "../../protocol/thread/v2.ts";

const path = z.string().min(1).max(512);
const revision = z.string().regex(/^[0-9a-f]{64}$/);
const paging = { revision: revision.nullish(), offset: z.int().nonnegative().nullish() };
const change = { path, expected: revision, key: z.string().regex(/^[a-zA-Z0-9._-]{1,100}$/) };
const actions = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("list"), path: path.nullish(), ...paging }),
  z.strictObject({ kind: z.literal("read"), path, ...paging }),
  z.strictObject({
    kind: z.literal("write"),
    ...change,
    data: z.string().max(349528),
    createOnly: z.boolean().nullish(),
  }),
  z.strictObject({ kind: z.literal("rename"), ...change, to: path }),
  z.strictObject({ kind: z.literal("remove"), ...change }),
]);

export function treeAction(input: unknown): TreeAction | undefined {
  const result = actions.safeParse(input);
  if (!result.success) return;
  const action = result.data;
  if ("offset" in action && action.offset && !action.revision) return;
  return action;
}
