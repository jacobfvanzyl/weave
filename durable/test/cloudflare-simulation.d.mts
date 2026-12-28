import type { TestContext } from "node:test";
export function simulate(
  t: TestContext,
): Promise<(path: string, body?: string, auth?: string) => Promise<Response>>;
