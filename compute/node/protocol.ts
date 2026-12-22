import { z } from "zod";
import { parseCommand } from "../commands.ts";
import type { Action } from "../service.ts";
import type { Embedding } from "./embedding.ts";
import { name } from "./embedding.ts";

const key = z.string().min(1).max(256);
const launch = z.strictObject({
  kind: z.literal("exec"),
  computer: name,
  key,
  argv: z.array(z.string()).min(1).max(2048).optional(),
  script: z.string().min(1).optional(),
  pty: z.boolean().default(false),
  waitMs: z.int().min(0).max(10000).default(0),
  here: z.string().optional(),
  continuous: z.boolean().default(false),
  hosted: z.strictObject({ tree: name, revision: z.int().positive(), revisionId: key }).optional(),
});
export type Call = (request: object) => Promise<any>;
export async function respond({ c, workspace, observe, refresh, visible }: Embedding, raw: unknown) {
  const { kind } = z.object({ kind: z.string() }).parse(raw);
  await refresh(["list", "inspect", "exec", "resume", "stop"].includes(kind));
  switch (kind) {
    case "list":
      return { kind: "list", computers: c.list().filter(visible).map(observe) };
    case "inspect":
      return {
        kind: "inspect",
        computer: observe(c.inspect(z.object({ computer: name }).parse(raw).computer)),
      };
    case "discard": {
      const { id, root } = z.object({ id: key, root: z.string().regex(/^[a-f0-9]{64}$/) }).parse(raw);
      return c.discard(id, root);
    }
    case "resume": {
      const variants = z.array(key).default([]);
      const { id, local, remote } = z.object({ id: key, local: variants, remote: variants }).parse(raw);
      if (!local.length && !remote.length) return c.resume(id);
      if (new Set([...local, ...remote]).size !== local.length + remote.length)
        throw Error("Conflicting choices");
      return c.resume(
        id,
        Object.fromEntries([
          ...local.map((k) => [k, "local"] as const),
          ...remote.map((k) => [k, "remote"] as const),
        ]),
      );
    }
    case "exec": {
      const r = launch.parse(raw);
      if (!!r.argv === !!r.script || (r.here !== undefined && r.hosted) || (r.continuous && !r.here))
        throw Error("Select one program and file source");
      const d = observe(c.inspect(r.computer));
      const prior = c.recorded(r.key);
      if (!prior && !d.available) throw Error("Computer offline");
      if (r.pty && !d.terminal) throw Error("Computer has no PTY");
      const program = r.argv ? { argv: r.argv, pty: r.pty } : { script: r.script!, pty: r.pty };
      if (!r.here && !r.hosted) {
        if (r.here !== undefined) throw Error("Missing directory");
        return c.exec({ key: r.key, computer: r.computer, program }, r.waitMs);
      }
      if (!workspace || (!prior && !d.permissions.includes("files")))
        throw Error("Computer has no directory adapter");
      const work = r.hosted
        ? { kind: "hosted" as const, ...r.hosted }
        : {
            kind: "directory" as const,
            reference: await workspace.claim(r.here!, r.computer, r.key, r.continuous),
            continuous: r.continuous,
          };
      return c.exec({ key: r.key, computer: r.computer, program, work }, r.waitMs);
    }
    default:
      return c.request(parseCommand(raw as Action) as Action);
  }
}
