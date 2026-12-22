import { digest } from "../../compute/engine/proposal.ts";

// A local helper pins the assignment and monthly allowance. Rotating its
// provider credential alone does not change the target of a reviewed link.
export function helperTarget(organization: string, id: string, limitCents: number) {
  return digest(["compute/managed/v1", organization, id, limitCents]);
}
