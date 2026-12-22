// Render the account-wide guide without credentials, a connection or a model.
import { directCheckout, directRecovery, hostedCheckout, placement } from "../mcp/guidance.ts";

console.log([
  "## Weave Compute",
  placement,
  "Use configured tools only. Check `$HOME/.local/bin/compute` if needed. " +
    "Discover authorized remote Computers with `weave_computers({})`. Check the helper's own permissions before use.",
  directCheckout,
  directRecovery,
  hostedCheckout,
  "weave_exec cannot see local files. Pin the reviewed hosted revision. Check exit and publication separately. " +
    "Use weave_status with the original hosted ID. Never relaunch an uncertain command.",
].join("\n\n"));
