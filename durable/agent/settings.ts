import { z } from "zod";

// Public creation choices shared by viewers and the installation's grant.
export const effort = z.enum(["low", "medium", "high", "xhigh", "max"]);
export const outputTokens = z.int().min(256).max(32768);
export const budget = (requests: number, output: number) =>
  `Use at most ${requests} provider requests per turn, including summaries, with ${output} output tokens per request. Reserve room to report results.`;
export const limits = z.strictObject({
  effort: effort.default("medium"),
  requests: z.int().min(1).max(128).default(24),
  output: outputTokens.default(32768),
});
export type Limits = z.infer<typeof limits>;
