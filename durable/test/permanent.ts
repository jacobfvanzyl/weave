import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Connection } from "../../compute/engine/host.ts";
import { plain, until } from "./machine.ts";

export const binary = process.env.WEAVE_TEST_COMPUTE_HOST;
export type Cleanup = { after(fn: () => void | Promise<void>): void };
export function permanent(t: Cleanup) {
  const dir = mkdtempSync("/tmp/weave-compute-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = join(dir, "state"),
    root = join(dir, "tree");
  mkdirSync(root);
  const connector = [binary!, "connect", state] as const;
  const start = async (launcher?: string) => {
    const child = spawn(binary!, ["serve", state, root, ...(launcher ? ["--launcher", launcher] : [])], {
      stdio: "inherit",
      env: { WEAVE_SETUP_CANARY: "fixture" },
    });
    const stop = async () => {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit");
        child.kill("SIGKILL");
        await exited;
      }
    };
    t.after(stop);
    await until(async () => {
      const connection = new Connection(connector);
      try {
        await connection.call("hello");
        return true;
      } catch {
        return false;
      } finally {
        connection.close();
      }
    });
    return stop;
  };
  const os = process.platform === "darwin" ? "macos" : "linux";
  const arch = process.arch === "arm64" ? "aarch64" : "x86_64";
  const placement = {
    computer: {
      id: "permanent",
      lifetime: "permanent" as const,
      capabilities: { os, arch, tools: ["bash"] },
    },
    tree: "fixture",
    environment: plain.environment,
    profile: { id: "native", trust: "personal", requires: { os, arch } },
  };
  return { dir, state, root, connector, start, placement };
}
