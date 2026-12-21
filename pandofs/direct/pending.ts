// Instantiate inside the single writer for this return namespace. The
// embedding supplies the private conditional binding and access decisions.
// Neither a command nor a Computer gets object-store credentials.
import {
  pendingStore,
  type PendingAction,
  type PendingBucket,
  type PendingIntent,
} from "@pandofs/contracts/pending";
import { isDeepStrictEqual as equal } from "node:util";
import { check } from "./helper.ts";
import type { Recovery } from "./transfer.ts";

export function temporaryReturns(
  bucket: PendingBucket,
  policy: {
    retained(input: Readonly<PendingIntent>): Promise<boolean>;
    authorize(action: PendingAction, input: Readonly<PendingIntent>): Promise<boolean>;
  },
): Recovery {
  return {
    retains: (i) => policy.retained(i),
    async open(input, current) {
      const scope = Object.freeze({ ...input });
      check(scope.from === "right" && scope.base && current());
      return pendingStore(bucket, async (action, intent) => {
        if (!current() || !equal(intent, scope)) return false;
        if ((action === "put" || action === "proof") && (await policy.retained(scope)) !== true) return false;
        return (await policy.authorize(action, scope)) === true && current();
      });
    },
  };
}
