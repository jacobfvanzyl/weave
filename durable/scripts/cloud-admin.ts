// Owner terminal only. The app and paired devices never receive the bearer,
// sealing key, or a grant-management RPC.
import { randomBytes } from "node:crypto";
import { constants, fstatSync, mkdirSync, openSync, readFileSync, closeSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { signIn } from "./chatgpt-login.ts";
import { z } from "zod";
import { repository } from "../cloud/git/model.ts";
import { projectId } from "../cloud/projects.ts";
import { computer } from "./computer-admin.ts";
import { helperTarget } from "../cloud/helper.ts";
import { archiveStatus } from "../cloud/archive.ts";
import { backup, treeStatus, verifyArchive, flushArchive } from "./tree-backup.ts";
import { importTree, ImportError } from "./tree-import.ts";

process.umask(0o077);
const file = join(
  process.env.XDG_CONFIG_HOME || join(homedir(), ".config"),
  "cloudflare/weave/production.json",
);
const url = z.string().refine((raw) => {
  try {
    const u = new URL(raw);
    return u.protocol === "https:" && raw === u.origin && !u.port;
  } catch {
    return false;
  }
});
const key = z.string().regex(/^[a-zA-Z0-9_-]{43}$/);
const token = z.object({ OWNER_KEY: key, PUBLIC_URL: url });
const device = z.string().regex(/^d-[\w-]{12}$/);
const result = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("passed"), input: z.int().nonnegative(), output: z.int().nonnegative() }),
  z.strictObject({
    state: z.enum(["pending", "failed"]),
    phase: z.string().regex(/^[a-z-]{1,32}$/),
    status: z.int().optional(),
  }),
]);
const status = z.strictObject({
  configured: z.boolean(),
  signingIn: z.boolean(),
  inference: z.enum(["blocked", "enabled"]),
  check: result.optional(),
});
const devices = z.strictObject({
  devices: z.array(
    z.strictObject({
      name: z
        .string()
        .max(96)
        .regex(/^[^\p{Cc}]+$/u),
      id: device,
      connections: z.number().int().nonnegative(),
      pairedAt: z.number(),
      lastSeenAt: z.number(),
    }),
  ),
});
const usage =
  "Prefix Project commands with --project ID, including github-status, github-authorize OWNER/NAME read|write (token on stdin), github-revoke OWNER/NAME. Expected status, tree-status, tree-archive-status, tree-flush, tree-drain, tree-verify, tree-backup DIRECTORY, tree-preview DIRECTORY, tree-import DIRECTORY APPROVAL, computer-status, computer-install-helper REQUEST.TARGET, computer-check-helper REQUEST.TARGET, computer-enable-fleet REQUEST.TARGET, computer-disable-fleet REQUEST.TARGET, computer-check-fleet REQUEST.TARGET, computer-install PERSONAL_ORG, computer-renew NAME, computer-provision PERSONAL_ORG, computer-revoke NAME, computer-rescue DIRECTORY, computer-keep-both DIGEST, computer-retry-capture TICKET, computer-retry-cleanup TICKET, computer-check-unknown ID, computer-release-unknown ID, tree-initialize initialize-empty, pair [name], login, check-subscription, revoke-device ID, revoke-grant or init https://worker.example";
const fail = (reason: string): never => {
  console.error(reason);
  process.exit(1);
};

function credentials() {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.mode & 0o077 || stat.size > 65536)
      return fail("Expected a private, owner-readable configuration file.");
    return token.parse(JSON.parse(readFileSync(fd, "utf8")));
  } finally {
    closeSync(fd);
  }
}

async function run(input: string[]) {
  const project = input[0] === "--project" ? projectId.parse(input[1]) : undefined;
  const [command, arg, ...rest] = project ? input.slice(2) : input;
  const github = ["github-status", "github-authorize", "github-revoke"].includes(command);
  if (github && !project) return fail(usage);
  if (
    project &&
    !github &&
    ![
      "tree-status",
      "tree-archive-status",
      "tree-flush",
      "tree-drain",
      "tree-verify",
      "tree-backup",
    ].includes(command)
  )
    return fail(usage);
  if (
    (rest.length && !(["tree-import", "github-authorize"].includes(command) && rest.length === 1)) ||
    (arg !== undefined &&
      ![
        "github-authorize",
        "github-revoke",
        "init",
        "pair",
        "revoke-device",
        "tree-initialize",
        "tree-backup",
        "tree-preview",
        "tree-import",
        "computer-provision",
        "computer-install",
        "computer-install-helper",
        "computer-check-helper",
        "computer-enable-fleet",
        "computer-disable-fleet",
        "computer-check-fleet",
        "computer-renew",
        "computer-rescue",
        "computer-keep-both",
        "computer-retry-capture",
        "computer-retry-cleanup",
        "computer-check-unknown",
        "computer-release-unknown",
        "computer-revoke",
      ].includes(command))
  )
    return fail(usage);
  if (command === "init") {
    if (!url.safeParse(arg).success) return fail(usage);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const generate = () => randomBytes(32).toString("base64url");
    writeFileSync(
      file,
      JSON.stringify({ PUBLIC_URL: arg, OWNER_KEY: generate(), MODEL_SEAL: generate() }) + "\n",
      { mode: 0o600, flag: "wx" },
    );
    console.log("Created " + file);
    return;
  }
  if (
    ![
      "status",
      "pair",
      "login",
      "check-subscription",
      "revoke-device",
      "revoke-grant",
      "github-status",
      "github-authorize",
      "github-revoke",
      "tree-status",
      "tree-archive-status",
      "tree-flush",
      "tree-drain",
      "tree-backup",
      "tree-preview",
      "tree-import",
      "tree-initialize",
      "tree-verify",
      "computer-provision",
      "computer-install",
      "computer-install-helper",
      "computer-check-helper",
      "computer-enable-fleet",
      "computer-disable-fleet",
      "computer-check-fleet",
      "computer-renew",
      "computer-rescue",
      "computer-keep-both",
      "computer-retry-capture",
      "computer-retry-cleanup",
      "computer-check-unknown",
      "computer-release-unknown",
      "computer-revoke",
      "computer-status",
    ].includes(command)
  )
    return fail(usage);
  if ((command === "pair" || command === "login") && !process.stdout.isTTY)
    return fail("Use an interactive terminal for codes.");
  const { OWNER_KEY, PUBLIC_URL } = credentials();
  const post = async (method: string, data: object = {}) => {
    const r = await fetch(PUBLIC_URL + "/owner/" + method, {
      method: "POST",
      redirect: "error",
      headers: { authorization: "Bearer " + OWNER_KEY, "content-type": "application/json" },
      body: JSON.stringify(project ? { ...data, project } : data),
      signal: AbortSignal.timeout(
        method === "model/check" || method === "model/complete"
          ? 100000
          : method === "tree/flush" ||
              method === "tree/import" ||
              method === "compute/rescue-page" ||
              method === "compute/keep-both"
            ? 300000
            : method === "compute/authorize"
              ? 60000
              : 20000,
      ),
    });
    if (!r.ok) {
      if (method === "tree/import")
        throw new ImportError(
          "Import request failed (HTTP " +
            r.status +
            "). Check tree-status and retry with the same directory and approval to confirm publication.",
        );
      return fail("Operator request failed (HTTP " + r.status + ").");
    }
    return r;
  };
  if (github) {
    const summary = z.strictObject({
      project: projectId,
      repository: repository.nullable(),
      access: z.enum(["read", "write", "revoked"]).nullable(),
      epoch: z.int().nonnegative(),
    });
    let target: string | undefined, expect: string | undefined;
    if (command !== "github-status") {
      target = repository.parse(arg);
      if (command === "github-authorize") {
        expect = z.enum(["read", "write"]).parse(rest[0]);
        if (process.stdin.isTTY)
          return fail("Provide a dedicated single-repository token on standard input.");
        let input = "";
        for await (const chunk of process.stdin) {
          input += chunk.toString();
          if (input.length > 1024) return fail("Unexpected credential length.");
        }
        const secret = input.trim();
        if (!/^[a-zA-Z0-9_.-]{16,512}$/.test(secret)) return fail("Expected one single-repository token.");
        await post("github/authorize", { repository: target, access: expect, token: secret });
      } else {
        expect = "revoked";
        await post("github/revoke", { repository: target });
      }
    }
    const state = summary.parse(await (await post("github/status")).json());
    if (state.project !== project || (target && (target !== state.repository || expect !== state.access)))
      return fail("Grant change is unconfirmed. Check github-status.");
    console.log(JSON.stringify(state));
    return;
  }
  if (command === "tree-preview" || command === "tree-import") {
    if (!arg || (command === "tree-import" && !rest[0])) return fail(usage);
    const output = await importTree(
      arg,
      rest[0],
      join(dirname(file), "imports"),
      async (method, data) => (await post(method, data)).json(),
      PUBLIC_URL,
    );
    console.log(JSON.stringify(output));
    return;
  }
  if (["computer-enable-fleet", "computer-disable-fleet", "computer-check-fleet"].includes(command)) {
    if (!arg || !/^[a-f0-9]{64}\.[a-f0-9]{64}$/.test(arg)) return fail(usage);
    const [request, target] = arg.split(".");
    const enabled = command === "computer-enable-fleet";
    if (command !== "computer-check-fleet") await post("compute/authorize-fleet", { request, target, enabled });
    const receipt = z.strictObject({
      request: z.literal(request),
      target: z.literal(target),
      enabled: command === "computer-check-fleet" ? z.boolean() : z.literal(enabled),
    });
    const result = receipt.parse(await (await post("compute/check-fleet", { request, target })).json());
    console.log(JSON.stringify({ enabled: result.enabled }));
    return;
  }
  if (command === "computer-install-helper" || command === "computer-check-helper") {
    if (!arg || !/^[a-f0-9]{64}\.[a-f0-9]{64}$/.test(arg)) return fail(usage);
    const [request, target] = arg.split(".");
    const fields = { request, target };
    if (command === "computer-install-helper") await post("compute/install-helper", fields);
    const receipt = z.strictObject({
      installed: z.boolean(),
      request: z.literal(request),
      target: z.literal(target),
    });
    const result = receipt.parse(await (await post("compute/check-helper", fields)).json());
    console.log(JSON.stringify({ installed: result.installed }));
    return;
  }
  if (command.startsWith("computer-")) {
    const output = await computer(command, arg, dirname(file), async (method, data) =>
      (await post(method, data)).json(),
    );
    if ("reason" in output && output.reason) return fail(output.reason);
    if (command === "computer-status" && "reusable" in output && output.reusable) {
      const target = helperTarget(output.organization, output.id, output.limitCents);
      console.log(JSON.stringify({ ...output, helperTarget: target }));
    } else console.log(JSON.stringify(output));
    return;
  }
  const archiveCall = async (method: string, data?: object) => {
    const body = await (await post(method, data)).json();
    if (method === "tree/status" && treeStatus.parse(body).tree !== (project ?? "working"))
      throw Error("Wrong Working Tree");
    return body;
  };
  if (command === "tree-archive-status") {
    const status = archiveStatus.parse(await archiveCall("tree/archive-status"));
    if (status.tree !== (project ?? "working")) return fail("Unexpected Working Tree.");
    console.log(JSON.stringify(status));
    return;
  }
  if (command === "tree-flush" || command === "tree-drain") {
    const head = await flushArchive(archiveCall, command === "tree-drain");
    console.log(JSON.stringify(head));
    return;
  }
  if (command === "tree-verify") {
    try {
      const head = await verifyArchive(archiveCall);
      console.log(JSON.stringify(head));
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ERR_MODULE_NOT_FOUND")
        return fail("Run npm run build in cloud/ to build the matching owner verifier.");
      if (error instanceof Error && "code" in error && error.code === "limit")
        return fail("This history needs an offline audit. Use tree-backup and the pinned recovery reader.");
      return fail(
        "Could not verify the complete history. Check for writes and preserve the original bucket.",
      );
    }
    return;
  }
  if (command === "tree-backup") {
    if (!arg) return fail(usage);
    const head = await backup(arg, archiveCall);
    console.log(JSON.stringify(head));
    return;
  }
  if (command.startsWith("tree-")) {
    if (command === "tree-initialize" && arg !== "initialize-empty") return fail(usage);
    const response = await post(command.replace("-", "/"), arg ? { confirm: arg } : {});
    const value = treeStatus.parse(await response.json());
    if (value.tree !== (project ?? "working")) return fail("Unexpected Working Tree.");
    console.log(JSON.stringify(value));
    return;
  }
  if (command === "status") {
    const model = status.parse(await (await post("model/status")).json());
    const clients = devices.parse(await (await post("devices/list")).json());
    console.log(JSON.stringify({ origin: PUBLIC_URL, model, devices: clients.devices }, null, 2));
    return;
  }
  if (command === "pair") {
    const response = await post("devices/offer", { name: arg });
    const offer = z
      .strictObject({
        url: z.literal(PUBLIC_URL.replace(/^https:/, "wss:")),
        code: z.string().regex(/^[A-Z0-9]{26}$/),
        expiresAt: z.number(),
      })
      .parse(await response.json());
    console.log(
      "Use this link in Weave before " + new Date(offer.expiresAt).toISOString() + ". Keep it private.",
    );
    console.log("weave://pair-dispatcher?" + new URLSearchParams({ url: offer.url, code: offer.code }));
    return;
  }
  if (command === "check-subscription") {
    const r = await post("model/check", { confirm: "one-subscription-request" });
    const check = result.parse(await r.json());
    console.log(JSON.stringify(check));
    if (check.state !== "passed") process.exitCode = 1;
    return;
  }
  if (command === "login") {
    const ok = await signIn(post, (local) =>
      console.log("Open on this Mac (127.0.0.1, then auth.openai.com) within ten minutes.\n" + local),
    );
    if (!ok) return fail("Sign-in expired or declined. Check status before retrying.");
    console.log("ChatGPT sign-in saved. The owner must verify the subscription before live turns.");
    return;
  }
  if (command === "revoke-device") {
    await post("devices/revoke", { deviceId: device.parse(arg) });
    console.log("Device removed.");
    return;
  }
  const seat = z.object({ revoked: z.boolean().nullable() }).parse(await (await post("model/revoke")).json());
  console.log(
    seat.revoked === false
      ? "Local grant removed. Upstream revocation was not confirmed."
      : "This installation has no active grant.",
  );
}
// Do not print validation details or an upstream body that could contain credentials.
run(process.argv.slice(2)).catch((error) =>
  fail(
    error instanceof ImportError
      ? error.message
      : "Cloud administration failed. Verify the command, private configuration and connection.",
  ),
);
