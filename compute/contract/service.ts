// Values persisted for execution. No tool call, approval answer, task,
// journal or provider credential belongs to this contract.
import type { Execution } from "./index.ts";
import type { Decision } from "./policy.ts";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export type Selection = {
  tree?: string | null;
  directory?: string;
  environment?: string | null;
  compute?: string | null;
  computer?: string;
  environmentVersion?: string;
};
export type Target = Selection & {
  home?: string | null;
  grant?: string;
  revision?: number;
  placement?: Pick<Execution, "computer" | "profile" | "environment" | "access">;
  decision?: Decision;
};

// Keep the original operation names and argument objects in the private
// placement fingerprint. Existing tickets can be checked after an upgrade.
export type Resolve = Selection & {
  home: string | null;
  key?: string;
  name: string;
  args: Record<string, Json>;
  minimumRevision?: number;
};
export type Operation = Pick<Resolve, "name" | "args"> & {
  service: string;
  key: string;
  target: Target;
};
export type Receipt = {
  state: "succeeded" | "failed" | "cancelled" | "unknown" | "retry" | "publish";
  text?: string;
  revision?: number;
};

type MaybeAsync<T> = T | Promise<T>;
// Cancelling a wait never decides the outcome of an attempted launch.
type Execute<T, R> = (operation: T, signal?: AbortSignal) => MaybeAsync<R | null | undefined>;
export type Service<T extends Operation = Operation, R extends Receipt = Receipt> = {
  caller?: string;
  resolve(request: Resolve): T["target"] | null;
  describe(operation: T): string;
  authorized(operation: T): MaybeAsync<boolean>;
  start: Execute<T, R>;
  publish?: Execute<T, R>;
  reconcile?: Execute<T, R>;
};
