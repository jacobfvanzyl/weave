import { z } from "zod";

// Public creation choices shared by viewers and the installation's grant.
export const effort = z.enum(["low", "medium", "high", "xhigh", "max"]);
export const limits = z.strictObject({
  effort: effort.default("medium"),
  requests: z.int().min(1).max(128).default(24),
  output: z.int().min(256).max(32768).default(4096),
});
export type Limits = z.infer<typeof limits>;
