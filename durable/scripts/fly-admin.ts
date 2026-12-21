// Owner terminal only. flyctl authenticates the limit-setting operations.
// Never copy the Fly sign-in or an organization credential to the Worker.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import {
  actions,
  allowance,
  assignment,
  configuration,
  grantId,
  monthlyCents,
  reusableActions,
  reusableSeconds,
  version,
  verifyScope,
  unsampled,
  type Assignment,
} from "../../compute/engine/sprites/assigned.ts";

// Child IDs are compound. A bare root ID must never reach DELETE.
export const childId = z.string().regex(/^[0-9a-f]{32}:[0-9a-f]{64}$/);
const slug = z.string().regex(/^[a-zA-Z0-9_-]+$/);
const fail = (stage = "unconfirmed") => {
  throw Error("Unconfirmed Fly operation (" + stage + ")");
};

function fly(args: string[], input?: string) {
  const env = { ...process.env };
  for (const key of ["FLY_API_TOKEN", "FLY_ACCESS_TOKEN", "SPRITE_TOKEN", "SPRITES_TOKEN", "SPRITE_NAME"])
    delete env[key];
  const result = spawnSync("flyctl", ["sprites", ...args], { input, encoding: "utf8", timeout: 45000, env });
  if (result.status !== 0) return fail();
  return result.stdout;
}

export function personal(organization: string) {
  slug.parse(organization);
  const info = JSON.parse(fly(["list", "--org", "personal", "--prefix", "weave-", "--json"]));
  if (info.org?.name !== organization) fail();
  return function call(method: string, path: string, data?: object, absent = false) {
    const text = fly(
      [
        "api",
        "--org",
        "personal",
        "/v1/" + path,
        "--max-time",
        "35",
        "-sS",
        "-X",
        method,
        "-H",
        "Sprites-Api-Version: " + version,
        "-H",
        "Content-Type: application/json",
        "-w",
        "\n%{http_code}",
        ...(data ? ["--data-binary", "@-"] : []),
      ],
      data ? JSON.stringify(data) : undefined,
    );
    const code = Number(text.slice(-3));
    if (absent && code === 404) return null;
    if (![200, 201, 202, 204].includes(code)) fail(method + " " + path.split("/")[0] + " " + code);
    const body = text.slice(0, -4);
    return body ? JSON.parse(body) : {};
  };
}

export type Receipt = {
  name: string;
  label: string;
  organization: string;
  id?: string;
  child?: string;
  grantId?: string;
};
type Call = ReturnType<typeof personal>;
export function owned(call: Call, r: Receipt) {
  const s = call("GET", "sprites/" + slug.parse(r.name), undefined, true);
  if (
    s &&
    (!s.id ||
      s.organization !== r.organization ||
      s.name !== r.name ||
      !Array.isArray(s.labels) ||
      !s.labels.includes(r.label) ||
      (r.id && s.id !== r.id))
  )
    fail();
  return s;
}

export function revokeChild(call: Call, r: Receipt) {
  if (r.child) call("DELETE", "tokens/" + childId.parse(r.child), undefined, true);
}

// The renewable child has no right to change price, provision, mint or
// destroy. A new receipt is written before a potentially ambiguous handoff.
async function issue(call: Call, receipt: Receipt, reusable: boolean, record: (r: Receipt) => void) {
  const { name, label, id, organization } = receipt;
  const res = call("POST", "tokens", {
    ttl: reusable ? reusableSeconds : 7200,
    sprites: { [name]: reusable ? reusableActions : actions },
    description: "Weave " + name,
  });
  receipt.child = childId.parse(res.id);
  const grant = assignment.parse({
    organization,
    machine: {
      name,
      label,
      id,
      spendCents: reusable ? monthlyCents : allowance,
      ...(reusable ? { reusable: true } : {}),
    },
    token: res.token,
  });
  if (reusable) receipt.grantId = await grantId(grant.token);
  record(receipt);
  await verifyScope(grant);
  return grant;
}

export async function renew(
  previous: Receipt,
  record: (r: Receipt) => void,
  authorize: (input: Assignment) => Promise<void>,
) {
  const { name, label, id, organization } = previous;
  if (!previous.child || !previous.grantId || !id) throw Error("Missing assignment");
  const call = personal(organization);
  const vm = owned(call, previous);
  if (vm?.status !== "cold" || vm.spend_limit?.amount_cents !== monthlyCents) fail("renewal");
  const next: Receipt = { name, label, id, organization };
  let grant: Assignment;
  try {
    grant = await issue(call, next, true, record);
  } catch (error) {
    if (next.child !== previous.child) revokeChild(call, next);
    throw error;
  }
  if (next.child === previous.child || next.grantId === previous.grantId) fail("unchanged child");
  // Never revoke either grant on an uncertain commit.
  await authorize(grant);
  revokeChild(call, previous);
}

export async function allocate(
  organization: string,
  record: (r: Receipt) => void,
  authorize: (input: Assignment) => Promise<void>,
  reusable = false,
) {
  const cents = reusable ? monthlyCents : allowance;
  const call = personal(organization);
  const receipt: Receipt = { organization, name: "weave-" + randomUUID(), label: "owner-" + randomUUID() };
  const { name, label } = receipt;
  const path = "sprites/" + name;
  if (call("GET", "tokens/self").format !== "macaroon" || call("GET", path, undefined, true) !== null) fail();
  record(receipt);
  let sent = false;
  let stage = "creation";
  try {
    const created = call("POST", "sprites", {
      name,
      start: false,
      labels: [label],
      config: configuration,
      url_settings: { auth: "sprite" },
    });
    receipt.id = slug.parse(created.id);
    record(receipt);
    const cold = () => {
      const vm = owned(call, receipt);
      if (
        !vm ||
        vm.status !== "cold" ||
        vm.last_running_at != null ||
        vm.backend !== "sprites_2" ||
        vm.url_settings?.auth !== "sprite" ||
        vm.stop_reason?.reason === "spend_limit" ||
        Object.entries(configuration).some(([k, v]) => vm.config?.[k] !== v)
      )
        fail();
      return vm;
    };
    stage = "cold allocation";
    const before = cold().spend_limit;
    if (
      before != null &&
      (before.amount_cents !== null || before.reached !== false || before.reached_at != null)
    )
      fail();
    // The PUT response may omit the immutable ID. Read it back by name and
    // require the same owner, ID, fresh machine and confirmed budget.
    stage = "spend limit";
    call("PUT", path, { spend_limit: { amount_cents: cents } });
    stage = "spend readback";
    const limit = cold().spend_limit;
    if (
      limit?.amount_cents !== cents ||
      limit.reached !== false ||
      limit.reached_at != null ||
      (limit.month_spend_cents !== 0 && !unsampled(limit))
    )
      fail();
    stage = "mint";
    const grant = await issue(call, receipt, reusable, record);
    stage = "handoff";
    sent = true;
    await authorize(grant);
  } catch (error) {
    // After handoff even a missing reply can mean the machine is already
    // authorized. Retain its disk and reconnect by receipt in that case.
    if (!sent) {
      revokeChild(call, receipt);
      const vm = owned(call, receipt);
      if (vm?.status === "cold" && vm.last_running_at == null) {
        call("DELETE", path);
        for (let i = 0; i < 8 && owned(call, receipt); i++) await delay(800);
        if (owned(call, receipt)) fail();
      }
    }
    if (error instanceof Error && /^Unconfirmed Fly operation \([A-Z]+ [a-z]+ \d{3}\)$/.test(error.message))
      throw error;
    fail(stage);
  }
  return receipt;
}
