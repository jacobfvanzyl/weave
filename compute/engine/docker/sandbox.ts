// An owner-prepared OCI image. No bind mounts, Docker socket, image builds,
// package credentials or checkout in the image. Only fixed helpers run as root.
import { DirectoryPipe } from "./pipe.ts";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import type { Bytes } from "../../adapters/channel.ts";
import { origin, receipt, supervisorPage } from "../../adapters/local.ts";
import type { Template } from "../sandbox.ts";
import type { Remote } from "../../contract/machine.ts";

const label = "dev.weave.sandbox";
const helper = "/usr/local/libexec/";
const hex = /^[0-9a-f]{64}$/;

export function dockerSandbox(context: string, image: string, id = "docker"): Template {
  if (!/^[\w.-]+$/.test(context) || !/^sha256:[a-f0-9]{64}$/.test(image))
    throw Error("Explicit Docker context and immutable image required");
  async function* exchange(args: string[], body?: Bytes, current = () => true) {
    if (!current()) throw Error("Grant unavailable");
    const p = spawn("docker", ["--context", context, ...args], { timeout: 300000 });
    p.stderr.resume();
    const done = once(p, "close");
    const writing = pipeline(body ?? [], p.stdin);
    void done.catch(() => {});
    void writing.catch(() => p.kill());
    try {
      for await (const b of p.stdout) {
        if (!current()) throw Error("Grant revoked");
        yield b;
      }
      const [[code]] = await Promise.all([done, writing]);
      if (code !== 0 || !current()) throw Error("Docker " + args[0] + " interrupted");
    } finally {
      if (p.exitCode === null) p.kill();
      await Promise.allSettled([done, writing]);
    }
  }
  async function docker(args: string[], request?: object) {
    const parts: Buffer[] = [];
    let size = 0;
    for await (const b of exchange(
      args,
      request
        ? (async function* () {
            yield Buffer.from(JSON.stringify(request));
          })()
        : undefined,
    )) {
      if ((size += b.length) > 512 * 1024) throw Error("Oversize Docker receipt");
      parts.push(b);
    }
    return Buffer.concat(parts).toString().trim();
  }
  return {
    id,
    image,
    route: "docker:" + context,
    limits: { cpus: 2, memoryMiB: 2048 },
    capabilities: { os: "linux", arch: "x86_64", tools: ["node", "cargo", "rustc", "bash"] },
    ownership: { uid: 23456, gid: 23456 },
    online: () => true,
    open(instance, db) {
      db.exec("CREATE TABLE IF NOT EXISTS sandbox_docker(instance TEXT PRIMARY KEY, container TEXT UNIQUE)");
      const name = "weave-wve381-" + instance;
      let pinned = db.prepare("SELECT container FROM sandbox_docker WHERE instance=?").get(instance)
        ?.container as string | undefined;
      function container() {
        if (!pinned || !hex.test(pinned)) throw Error("Unconfirmed container");
        return pinned;
      }
      async function inspect() {
        const found = await docker([
          "ps",
          "-aq",
          "--no-trunc",
          "--filter",
          "label=" + label + "=" + instance,
        ]);
        if (!found) return;
        if (!hex.test(found) || (pinned && pinned !== found)) throw Error("Wrong Sandbox instance");
        const fields = await docker([
          "inspect",
          "--type",
          "container",
          "--format",
          '{{.Name}} {{.Image}} {{index .Config.Labels "dev.weave.sandbox"}} {{.HostConfig.NetworkMode}} {{len .Mounts}} {{.State.Status}}',
          found,
        ]);
        const [actual, base, owner, network, mounts, status] = fields.split(" ");
        if (
          actual !== "/" + name ||
          base !== image ||
          owner !== instance ||
          network !== "none" ||
          mounts !== "0"
        )
          throw Error("Unverified Sandbox");
        if (!pinned) {
          db.prepare("INSERT INTO sandbox_docker VALUES(?,?)").run(instance, found);
          pinned = found;
        }
        return status;
      }
      let pipe: DirectoryPipe | undefined;
      function connect() {
        if (pipe?.readyState === 1) return pipe;
        const child = spawn("docker", [
          "--context",
          context,
          "exec",
          "-i",
          container(),
          "/usr/bin/env",
          "-i",
          "/usr/local/bin/node",
          helper + "verifier.mjs",
        ]);
        child.stderr.resume();
        const next = new DirectoryPipe(child.stdout, child.stdin);
        child.once("error", () => next.close());
        next.once("close", () => child.kill());
        pipe = next;
        return next;
      }
      const call = (request: object) =>
        docker(["exec", "-i", container(), helper + "sandbox-control"], request);
      async function state(id: string) {
        const data = await call({ id, action: "read" });
        if (data === "missing") return;
        const r = receipt.parse(JSON.parse(data));
        if (r.id !== id) throw Error("Mismatched process");
        return r;
      }
      async function control(r: Remote, action: object) {
        if ((await call({ id: r.process, action: "control", control: action })) !== "ok")
          throw Error("Control unconfirmed");
      }
      return {
        exists: async () => !!(await inspect()),
        async acquire() {
          let status = await inspect();
          if (!status) {
            if (pinned) throw Error("Sandbox disappeared");
            const created = await docker([
              "create",
              "--pull",
              "never",
              "--name",
              name,
              "--label",
              label + "=" + instance,
              "--network",
              "none",
              "--cpus",
              "2",
              "--memory",
              "2g",
              "--memory-swap",
              "2g",
              "--pids-limit",
              "256",
              "--security-opt",
              "no-new-privileges",
              "--cap-drop",
              "ALL",
              ...["CHOWN", "DAC_OVERRIDE", "FOWNER", "KILL", "SETUID", "SETGID"].flatMap((c) => [
                "--cap-add",
                c,
              ]),
              "--no-healthcheck",
              "--init",
              "--entrypoint",
              "/usr/bin/sleep",
              image,
              "infinity",
            ]);
            status = await inspect();
            if (container() !== created) throw Error("Different Sandbox");
          }
          if (status === "created" || status === "exited") await docker(["start", container()]);
          else if (status !== "running") throw Error("Sandbox unavailable");
        },
        async *channel(ref, body, current) {
          if (!hex.test(ref) || !current()) throw Error("Invalid attachment");
          const link = connect();
          let complete = false;
          try {
            yield* link.request(ref, body, current);
            complete = true;
          } finally {
            // A withdrawn grant can prevent even a cancellation frame.
            // Drop the link on interruption. Never replay an operation here.
            if (!complete) link.close();
          }
        },
        async start(l) {
          if (!l.directory || !hex.test(l.directory)) throw Error("Missing attachment");
          await call({
            action: "start",
            id: l.id,
            ref: l.directory,
            argv: "argv" in l ? l.argv : ["/bin/bash", "--noprofile", "--norc", "-c", l.script],
            deadline: l.deadline ?? Date.now() + 180000,
            size: l.size,
          });
          for (let i = 0; i < 5; i++) {
            if (await state(l.id)) return origin(l.id);
            await sleep(30);
          }
          throw Error("Unconfirmed supervisor");
        },
        lookup: async (id) => ((await state(id)) ? origin(id) : null),
        async read(r) {
          const page = await state(r.process);
          if (!page) throw Error("Missing supervisor receipt");
          return supervisorPage(r, page);
        },
        write: (r, data) => control(r, { kind: "write", data: Buffer.from(data).toString("base64") }),
        resize: (r, size) => control(r, { kind: "resize", size }),
        stop: (r) => control(r, { kind: "stop" }),
        async destroy() {
          pipe?.close();
          if (await inspect()) await docker(["rm", "-f", container()]);
          if (await inspect()) throw Error("Removal unconfirmed");
        },
        async close() {
          pipe?.close();
        },
      };
    },
  };
}
