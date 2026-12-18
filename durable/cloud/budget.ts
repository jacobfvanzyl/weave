// The local pilot accounts in simulated cents. Provider-side spend telemetry
// is advisory and delayed. This ledger has no reset at a month boundary.
export type Limits = { pool: number; perRun: number };
export type BudgetEnv = {
  SPRITES_TEST_POOL_CENTS?: string;
  SPRITES_TEST_LIMIT_CENTS?: string;
};

export function limits(env: BudgetEnv): Limits | undefined {
  const pool = env.SPRITES_TEST_POOL_CENTS;
  const perRun = env.SPRITES_TEST_LIMIT_CENTS;
  if (!pool || !perRun || !/^[1-9]\d{0,8}$/.test(pool) || !/^[1-9]\d{0,8}$/.test(perRun)) return;
  if (Number(pool) > 100_000_000 || Number(perRun) > Number(pool)) return;
  return { pool: Number(pool), perRun: Number(perRun) };
}

export function budgetReport(policy: Limits, spentMicros: number) {
  const reserved = spentMicros / 10_000;
  if (!Number.isSafeInteger(reserved) || reserved < 0) throw Error("Invalid Computer ledger");
  return {
    units: "simulated-cents",
    invoiceCap: false,
    ...policy,
    reserved,
    remaining: Math.max(0, policy.pool - reserved),
  };
}
