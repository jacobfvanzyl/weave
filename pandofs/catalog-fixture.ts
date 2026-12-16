import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  readFileSync,
  readdirSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import { TreeCatalog, WorkingTree } from "./index.ts";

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
  const services: ReturnType<TreeCatalog["serve"]>[] = [];
  t.after(async () => {
    db.close();
    for (const service of services) await service.close();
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
      const server = catalog.serve(resolve("target/debug/examples/tree_backend"));
      services.push(server);
      const grant = await server.issue(project, tree, {
        prefix,
        writable: true,
        expiresAt: Date.now() + 120000,
      });
      return { files: new WorkingTree(grant.client, db), grant, server };
    },
  };
}

// Check all objects including abandoned uploads that no revision references.
// A scoped SDK read alone cannot prove that private bytes were never stored.
export function assertNotStored(root: string, ...markers: string[]) {
  for (const file of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!file.isFile()) continue;
    const data = readFileSync(resolve(file.parentPath, file.name));
    for (const marker of markers) assert.ok(!data.includes(marker), "Found a local-only marker in storage");
  }
}
