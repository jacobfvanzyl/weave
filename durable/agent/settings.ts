import { z } from "zod";

// Public creation choices shared by viewers and the installation's grant.
export const effort = z.enum(["low", "medium", "high", "xhigh", "max"]);
export const options = z.strictObject({ effort: effort.default("medium") });

// Keep the fixed-budget comparison harness separate from personal creation.
export const benchmark = z.strictObject({
  requests: z.int().min(1).max(128),
  output: z.int().min(256).max(32768),
});
export type Benchmark = z.infer<typeof benchmark>;
export const budget = ({ requests, output }: Benchmark) =>
  `Use at most ${requests} provider requests per turn, including summaries, with ${output} output tokens per request. Reserve room to report results.`;
export type Options = z.infer<typeof options>;
