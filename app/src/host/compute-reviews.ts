import { z } from 'zod';
import type { ComputeReview } from '../../../protocol/thread/v2';

// These are directory receipts, separate from Pi's pending tool decisions.
const text = z.string().min(1);
const count = z.int().nonnegative();
const review = z.strictObject({
  id: z.string().regex(/^wp-[\w-]{22}$/),
  approval: z.string().regex(/^[0-9a-f]{64}$/),
  grant: z.string().regex(/^cg-[\w-]{22}$/),
  version: z.int().positive(),
  name: text,
  project: text,
  projectName: text,
  tree: text,
  directory: z.string(),
  revision: count,
  computer: text,
  profile: text,
  environment: text,
  command: text,
  background: z.boolean(),
  terminalControl: z.boolean().nullish(),
  limitMs: z.int().positive(),
  costMicros: count,
  billing: z.enum(['fixed', 'metered', 'simulated']),
  monthlyLimitMicros: count.nullable(),
  shared: z.boolean(),
  createdAt: count,
  expiresAt: z.int().positive(),
}) satisfies z.ZodType<ComputeReview>;

const page = z.strictObject({
  kind: z.literal('approvals'),
  before: z.int().positive().nullable(),
  approvals: z.array(review).max(6),
});

export function reviews(value: unknown, before = Number.MAX_SAFE_INTEGER) {
  const result = page.safeParse(value);
  if (
    !result.success ||
    (result.data.before && result.data.before >= before) ||
    new Set(result.data.approvals.map((r) => r.id)).size !== result.data.approvals.length
  )
    throw Error('Invalid Compute approval list.');
  return result.data;
}
