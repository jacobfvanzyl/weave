// Unknown operations must never become approval-free by default.
const reads = new Set([
  "weave_list",
  "weave_stat",
  "weave_read",
  "weave_glob",
  "weave_search",
  "weave_history",
  "weave_diff",
  "weave_checkpoint",
]);
export const fileRead = (name: string) => reads.has(name);

export { relativePath } from "../../compute/paths.ts";
