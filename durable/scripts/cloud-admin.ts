// Owner terminal only. The app and paired devices never receive the bearer,
// sealing key, or a grant-management RPC.
import { randomBytes } from "node:crypto";
import { constants, fstatSync, mkdirSync, openSync, readFileSync, closeSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { z } from "zod";
import { computer } from "./computer-admin.ts";
import { backup, treeStatus } from "./tree-backup.ts";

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
const login = z.union([
  z.strictObject({
    url: z.literal("https://auth.openai.com/codex/device"),
    code: z.string().regex(/^[\w-]{4,32}$/),
  }),
  z.strictObject({ configured: z.boolean() }),
]);
const status = z.strictObject({
  configured: z.boolean(),
  signingIn: z.boolean(),
  inference: z.enum(["blocked", "enabled"]),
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
  "Expected status, tree-status, tree-verify, tree-backup DIRECTORY, computer-status, computer-provision PERSONAL_ORG, computer-revoke NAME, computer-rescue DIRECTORY, computer-keep-both DIGEST, computer-retry-capture TICKET, tree-initialize initialize-empty, pair [name], login, revoke-device ID, revoke-grant or init https://worker.example";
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

async function run([command, arg, ...rest]: string[]) {
  if (
    rest.length ||
    (arg !== undefined &&
      ![
        "init",
        "pair",
        "revoke-device",
        "tree-initialize",
        "tree-backup",
        "computer-provision",
        "computer-rescue",
        "computer-keep-both",
        "computer-retry-capture",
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
      "revoke-device",
      "revoke-grant",
      "tree-status",
      "tree-backup",
      "tree-initialize",
      "tree-verify",
      "computer-provision",
      "computer-rescue",
      "computer-keep-both",
      "computer-retry-capture",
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
      body: JSON.stringify(data),
      signal: AbortSignal.timeout(
        method === "model/login"
          ? 960000
          : method === "tree/verify"
            ? 300000
            : method === "compute/authorize"
              ? 60000
              : 20000,
      ),
    });
    if (!r.ok) return fail("Operator request failed (HTTP " + r.status + ").");
    return r;
  };
  if (command.startsWith("computer-")) {
    const output = await computer(command, arg, dirname(file), async (method, data) =>
      (await post(method, data)).json(),
    );
    if ("reason" in output && output.reason) return fail(output.reason);
    console.log(JSON.stringify(output));
    return;
  }
  if (command === "tree-backup") {
    if (!arg) return fail(usage);
    const head = await backup(arg, async (method, data) => (await post(method, data)).json());
    console.log(JSON.stringify(head));
    return;
  }
  if (command.startsWith("tree-")) {
    if (command === "tree-initialize" && arg !== "initialize-empty") return fail(usage);
    const response = await post(command.replace("-", "/"), arg ? { confirm: arg } : {});
    const value = treeStatus.parse(await response.json());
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
  if (command === "login") {
    const r = await post("model/login", { confirm: "device-code" });
    if (!r.body || !r.headers.get("content-type")?.includes("application/x-ndjson"))
      return fail("No login stream.");
    for await (const line of createInterface({ input: Readable.from(r.body) })) {
      const message = login.parse(JSON.parse(line));
      if ("code" in message)
        console.log("Open " + message.url + " (auth.openai.com) and enter " + message.code + " privately.");
      else if (message.configured) {
        console.log("Signed in. Check status separately for inference availability.");
        return;
      } else return fail("Sign-in did not finish.");
    }
    return fail("Lost sign-in response. Check status.");
  }
  if (command === "revoke-device") {
    await post("devices/revoke", { deviceId: device.parse(arg) });
    console.log("Device removed.");
    return;
  }
  await post("model/revoke");
  console.log("Removed this installation’s grant.");
}
// Do not print validation details or an upstream body that could contain credentials.
run(process.argv.slice(2)).catch(() =>
  fail("Cloud administration failed. Verify the command, private configuration and connection."),
);
