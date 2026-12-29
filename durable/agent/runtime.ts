import { join } from "node:path";

// Resolve beside the installed bundle, never via PATH or the selected Project.
export const runtime = join(
  import.meta.dirname,
  import.meta.filename.endsWith(".ts")
    ? "../../compute/runtime/target/release/weave-runtime"
    : "weave-runtime",
);
