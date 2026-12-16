import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import { TreeCatalog, TreeClient, WorkingTree } from "./index.ts";

export const mode = "--unencrypted-dev";
export const project = "project-A";

export function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync("/tmp/weave-catalog-"));
  const directory = root + "/source",
    repository = root + "/store";
  mkdirSync(directory);
  const options = { mode, repository, binary: resolve("target/debug/weave-import") } as const;
  const cli = (...args: string[]) =>
    JSON.parse(
      execFileSync(resolve("target/debug/pandofs"), [mode, "--json", ...args], { encoding: "utf8" }),
    );
  cli("init", repository);
  const database = root + "/catalog.db";
  let db = new DatabaseSync(database);
  let catalog = new TreeCatalog(db, options);
  const services: ReturnType<typeof spawn>[] = [];
  t.after(async () => {
    db.close();
    for (const child of services)
      if (child.exitCode === null && child.signalCode === null) {
        const stopped = once(child, "exit");
        child.kill();
        await stopped;
      }
    rmSync(root, { recursive: true, force: true });
  });
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: directory,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      },
    }).trim();
  const write = (path: string, value: string) => writeFileSync(directory + "/" + path, value);
  write("source", "initial");
  return {
    root,
    directory,
    repository,
    cli,
    git,
    write,
    get db() {
      return db;
    },
    get catalog() {
      return catalog;
    },
    folder: { project, role: "default", source: { kind: "folder", directory } } as const,
    init() {
      git("init", "--quiet", "--template=", "-b", "main");
      write("to-delete", "old");
      write(".gitignore", "ignored\n");
      git("add", ".");
      git("commit", "-qm", "initial");
      return git("rev-parse", "HEAD");
    },
    restart() {
      db.close();
      db = new DatabaseSync(database);
      catalog = new TreeCatalog(db, options);
    },
    async access(tree: string, prefix = "") {
      const server = spawn("bun", ["fixture.mjs", mode, repository, tree, prefix], {
        stdio: ["ignore", "pipe", "inherit"],
      });
      services.push(server);
      const lines = createInterface({ input: server.stdout });
      const hello = (await lines[Symbol.asyncIterator]().next()).value;
      if (!hello) throw Error("No grant");
      const { url, token } = JSON.parse(hello);
      const scoped = (id: string) => TreeClient.loopback(new URL(url), id, token);
      return { files: new WorkingTree(scoped(tree), db), scoped };
    },
  };
}
