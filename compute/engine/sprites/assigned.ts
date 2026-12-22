import { z } from "zod";
import type { Identity } from "../receipts.ts";

// Only the owner terminal can set a limit. The service receives a
// revocable child for one immutable ID. A reusable Sprite excludes DELETE.
export const endpoint = "https://api.sprites.dev";
export const version = "2026-12-01";
export const actions = ["read", "exec", "start", "stop", "destroy"];
export const allowance = 10;
export const monthlyCents = 500;
export const reusableActions = ["read", "exec", "start", "stop"];
export const reusableSeconds = 365 * 24 * 3600;
export const lifetime = 3600000;
export const margin = 10 * 60 * 1000;
export const configuration = {
  max_cpus: 1,
  max_ram_gb: 1,
  max_disk_gb: 10,
  auto_idle: true,
  idle_timeout_ms: 60000,
  ephemeral_disk: false,
} as const;
const uuid = "[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}";
export const assignment = z.strictObject({
  organization: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
  machine: z
    .strictObject({
      name: z.string().regex(new RegExp("^weave-" + uuid + "$")),
      label: z.string().regex(new RegExp("^owner-" + uuid + "$")),
      id: z.string().regex(new RegExp("^" + uuid + "$")),
      spendCents: z.union([z.literal(allowance), z.literal(monthlyCents)]),
      reusable: z.literal(true).optional(),
    })
    .refine((m) => m.spendCents === (m.reusable ? monthlyCents : allowance)),
  token: z.string().regex(/^[!-~]{16,10000}$/),
});
export type Assignment = z.infer<typeof assignment>;
export type AssignedMachine = Assignment["machine"];

// A non-secret receipt for confirming rotation after a lost reply.
export async function grantId(token: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return Buffer.from(digest).toString("hex");
}

// A new Sprite can have an enforced limit before the first usage sample.
// Require the complete, explicit unsampled shape. Never interpret missing
// fields, a previous cutoff, or an absent limit as budget authorization.
export function unsampled(limit: {
  month_spend_cents: number | null;
  spend_estimated_at?: unknown;
  reached_at?: unknown;
}) {
  return limit.month_spend_cents === null && limit.spend_estimated_at === null && limit.reached_at === null;
}

export function matches(assigned: AssignedMachine, machine: Identity) {
  return (
    assigned.id === machine.id &&
    assigned.name === machine.name &&
    assigned.label === machine.label &&
    assigned.spendCents === machine.spendCents
  );
}

// Check the authority which the provider actually issued. Refuse opaque
// grants, broader access and child minting, even from an authenticated owner.
export async function verifyScope({ machine, token }: Assignment) {
  const response = await fetch(endpoint + "/v1/tokens/self", {
    headers: { Authorization: "Bearer " + token, "Sprites-Api-Version": version },
    redirect: "manual",
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw Error("Unconfirmed Computer access");
  }
  const proof = z
    .object({
      format: z.literal("macaroon"),
      max_child_ttl: z.literal(0),
      expires_at: z.string(),
      caveats: z.array(z.object({ type: z.string(), body: z.unknown() })),
    })
    .parse(await response.json());
  const limits = proof.caveats.filter((c) => c.type === "Sprites");
  const end = Date.parse(proof.expires_at);
  const allowed = machine.reusable ? reusableActions : actions;
  const seconds = machine.reusable ? reusableSeconds : 7200;
  if (
    limits.length !== 1 ||
    !Number.isFinite(end) ||
    end < Date.now() + lifetime + margin ||
    end > Date.now() + seconds * 1000 + 60000
  )
    throw Error("Unusable Computer grant");
  const { sprites } = z
    .strictObject({ sprites: z.record(z.string(), z.array(z.string())) })
    .parse(limits[0].body);
  const scope = sprites[machine.id];
  if (
    Object.keys(sprites).length !== 1 ||
    scope?.length !== allowed.length ||
    !allowed.every((a) => scope.includes(a))
  )
    throw Error("Unscoped Computer access");
  return end;
}

// Run even the transfer helpers as a separate unprivileged UID. Never
// execute checkout contents during setup or as the image's sudo user.
// The PID namespace dies with its init, including daemonized grandchildren.
// On concurrent assignments a protected PID 1 verifies there are no
// descendants left before an individual collector can enter the directory.
export const supervisor = "/usr/local/libexec/compute-task";
export function controlTask(id: string, mode: "verify" | "TERM" | "KILL") {
  if (!/^[0-9a-f-]{36}$/.test(id)) throw Error("Invalid command receipt");
  return ["/usr/bin/sudo", "-n", "--", "/usr/bin/env", "-i", supervisor, mode, id];
}
export function isolated(argv: string[], directory: string, helper: boolean | "replica", task?: string) {
  if (task !== undefined && (helper || !/^[0-9a-f-]{36}$/.test(task))) throw Error("Invalid command receipt");
  if (
    helper
      ? directory !== "/var/tmp"
      : !/^\/var\/tmp\/(?:weave-work-[a-f0-9-]{36}|compute-[a-f0-9]{64}\/work)$/.test(directory)
  )
    throw Error("Invalid isolated directory");
  return [
    "/usr/bin/sudo",
    "-n",
    "--",
    "/usr/bin/unshare",
    "--mount",
    "--pid",
    "--fork",
    "--mount-proc",
    "--kill-child",
    "--",
    ...(task ? [supervisor, "run", task] : []),
    "/usr/bin/setpriv",
    "--reuid=23456",
    "--regid=23456",
    "--clear-groups",
    "--no-new-privs",
    "--",
    "/usr/bin/env",
    "-i",
    "-C",
    directory,
    "/usr/bin/timeout",
    "--foreground",
    "--kill-after=3s",
    helper === true ? "90s" : "3600s",
    ...argv,
  ];
}
