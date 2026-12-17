// A fixed, optional helper in the private installation. Nothing from the
// conversation becomes a command, an executable path or an environment key.
import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { Previewer } from "../native/publications.ts";

const response = z.strictObject({
  width: z.int().positive(),
  contentHeight: z.number().positive(),
  contentWidth: z.number().nonnegative(),
  messages: z.array(z.string().max(512)).max(32),
  png: z
    .string()
    .regex(/^iVBORw0KGgo[\w+/]*={0,2}$/)
    .max(1024 * 1024),
});

export function viewer(bin: string): Previewer | undefined {
  const helper = join(bin, "visual-preview", "preview");
  if (!existsSync(helper)) return;
  const meta = lstatSync(helper);
  if (
    !meta.isFile() ||
    meta.nlink !== 1 ||
    meta.uid !== process.getuid?.() ||
    meta.mode & 0o077 ||
    !(meta.mode & 0o100)
  )
    throw Error("Expected private preview executable");
  let running = 0;
  return async (request) => {
    if (running >= 2) throw Error("Preview busy");
    const home = mkdtempSync(join(tmpdir(), "weave-preview-"));
    running++;
    try {
      const data = await new Promise<string>((resolve, reject) => {
        const child = spawn(helper, [], {
          cwd: home,
          env: { PATH: "/usr/bin:/bin", HOME: home, TMPDIR: home },
          stdio: ["pipe", "pipe", "ignore"],
          detached: true,
        });
        const abort = () => {
          if (child.pid)
            try {
              process.kill(-child.pid, "SIGKILL");
            } catch {
              /* exited */
            }
        };
        const timer = setTimeout(abort, 15000);
        const chunks: Buffer[] = [];
        let bytes = 0;
        child.stdout.on("data", (b: Buffer) => {
          bytes += b.length;
          if (bytes > 1500000) abort();
          else chunks.push(b);
        });
        child.stdin.on("error", abort);
        child.once("error", () => {
          clearTimeout(timer);
          reject(Error("Preview unavailable"));
        });
        child.once("close", (code) => {
          clearTimeout(timer);
          if (code !== 0 || bytes > 1500000) return reject(Error("Preview unavailable"));
          resolve(Buffer.concat(chunks).toString("utf8"));
        });
        child.stdin.end(JSON.stringify(request));
      });
      const result = response.parse(JSON.parse(data));
      if (result.width !== request.width) throw Error("Preview size mismatch");
      return result;
    } finally {
      running--;
      rmSync(home, { recursive: true, force: true });
    }
  };
}
