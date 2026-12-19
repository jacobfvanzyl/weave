// The pilot has one explicitly initialized, non-sensitive sample. There is
// no repository argument, fallback to the owner's home or automatic import.
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  HostProvider,
  PandoReplica,
  TreeCatalog,
  TreeClient,
  WorkingTree,
  nativeFiles,
  resolveEnvironment,
} from "./index.ts";
import { ComputerPool } from "../durable/compute/pool.ts";
import { NativeProcesses } from "../durable/native/process-controller.ts";
import { fileRead } from "../durable/native/file-policy.ts";
import { filesOnly, execution } from "../durable/native/selection.ts";
import type { ResourcesModule } from "../durable/platform/resources.ts";

const mode = "--unencrypted-dev",
  project = "pilot";
async function seed(catalog: TreeCatalog, home: string) {
  const path = mkdtempSync(join(home, "sample-"));
  try {
    writeFileSync(
      join(path, "README.md"),
      "# Weave pilot\n\nRun `python3 -B -m unittest` here. Ask Pi to add a greeting or write another test. This example is shared across pilot Threads. Use sample data only.\n",
    );
    writeFileSync(join(path, "hello.py"), 'def greet(name):\n    return f"Hello, {name}!"\n');
    writeFileSync(
      join(path, "test_hello.py"),
      'import unittest\nfrom hello import greet\n\n\nclass Greetings(unittest.TestCase):\n    def test_greet(self):\n        self.assertEqual(greet("Weave"), "Hello, Weave!")\n',
    );
    const preview = await catalog.preview({
      project,
      role: "default",
      source: { kind: "folder", directory: path },
    });
    await catalog.approve(project, preview.tree, preview.approval);
    await catalog.publish(project, preview.tree);
  } finally {
    rmSync(path, { recursive: true, force: true });
  }
}

function privateDir(path: string) {
  const meta = lstatSync(path);
  if (!meta.isDirectory() || meta.uid !== process.getuid?.() || meta.mode & 0o077)
    throw Error("Private working directory required");
  return realpathSync(path);
}

// Renew a scoped loopback grant on demand. A retry after an error must look
// up the original publication. Never automatically retry a mutation.
function scoped(authority: ReturnType<TreeCatalog["serve"]>, tree: string, writable: boolean) {
  let current: Awaited<ReturnType<typeof authority.issue>> | undefined;
  let pending: ReturnType<typeof authority.issue> | undefined;
  let expires = 0;
  return new TreeClient(tree, async ({ tree: requested, ...input }, signal) => {
    if (requested !== tree) throw Error("Unbound tree");
    if (!current || Date.now() + 60_000 >= expires) {
      if (!pending) {
        const expiresAt = Date.now() + 3600_000;
        pending = authority
          .issue(project, tree, { prefix: "", writable, expiresAt })
          .then((value) => {
            current = value;
            expires = expiresAt;
            return value;
          })
          .finally(() => {
            pending = undefined;
          });
      }
      await pending;
    }
    return current!.client.request(input, signal);
  });
}

export const open: ResourcesModule["open"] = async (path, bin, personal, initialize) => {
  if (initialize) mkdirSync(path, { recursive: true, mode: 0o700 });
  const home = privateDir(path);
  const repository = join(home, "repository"),
    state = join(home, "replica"),
    machine = join(home, "machine"),
    work = join(home, "work");
  const index = join(home, "catalog.sqlite");
  if (!existsSync(repository)) {
    if (!initialize || existsSync(index)) throw Error("Missing pilot repository");
    execFileSync(join(bin, "pandofs"), [mode, "--json", "init", repository], { stdio: "pipe" });
  }
  if (!initialize && !existsSync(index)) throw Error("Missing pilot catalog");
  const db = new DatabaseSync(index);
  const cleanup: (() => Promise<void> | void)[] = [() => db.close()];
  async function close() {
    const errors = [];
    for (const release of cleanup.splice(0).reverse())
      try {
        await release();
      } catch (error) {
        errors.push(error);
      }
    if (errors.length) throw new AggregateError(errors, "Pilot cleanup failed");
  }
  try {
    const catalog = new TreeCatalog(db, { mode, repository, binary: join(bin, "weave-import") });
    if (initialize && !catalog.list(project).length) {
      const pending = catalog.pending(project);
      if (pending.length === 1) await catalog.publish(project, pending[0]);
      else if (!pending.length) await seed(catalog, home);
    }
    const { tree } = catalog.select(project);
    const authority = catalog.serve(join(bin, "tree_backend"));
    cleanup.push(() => authority.close());
    const files = new WorkingTree(scoped(authority, tree, true), db);
    const readonly = new WorkingTree(scoped(authority, tree, false), db);
    const config = {
      mode,
      repository,
      state,
      tree: files,
      binary: join(bin, "weave-replica"),
      lifetime: "permanent",
      live: true,
    } as const;
    db.exec("CREATE TABLE IF NOT EXISTS pilot_attachment(tree TEXT PRIMARY KEY,replica TEXT NOT NULL)");
    const saved = db.prepare("SELECT replica FROM pilot_attachment WHERE tree=?").get(tree);
    if (!saved && (!initialize || existsSync(work) || existsSync(state)))
      throw Error("Missing pilot replica identity");
    const replica = saved
      ? new PandoReplica(config, { replica: String(saved.replica), directory: work })
      : await PandoReplica.attach(config);
    if (
      realpathSync(work) !== work ||
      replica.attachment.directory !== work ||
      !lstatSync(work).isDirectory()
    )
      throw Error("Unexpected pilot attachment");
    if (!saved) db.prepare("INSERT INTO pilot_attachment VALUES(?,?)").run(tree, replica.attachment.replica);
    let revision = await files.head();
    const plan = resolveEnvironment({ tree, environment: { id: "pilot", version: "1" } });
    const profile = { id: "pilot", trust: "personal", requires: { tools: ["bash", "python3"] } };
    const { environment } = plan;
    const computer = {
      id: "homelab-pilot",
      lifetime: "permanent" as const,
      capabilities: { os: "linux", arch: "x86_64", tools: ["bash", "python3"] },
    };
    const selection = { tree, compute: "pilot", environment: environment.id };
    const sample = filesOnly("sample", tree, "Pilot sample");
    const options = [sample, ...execution(sample, environment, profile.id, [computer.id])];
    const provider = new HostProvider({
      db,
      placement: { computer, tree, profile, environment },
      replica,
      plan,
      requireLauncher: true,
      connector: [join(bin, "weave-compute-host"), "connect", machine],
    });
    cleanup.push(() => provider.close());
    const poolDB = new DatabaseSync(join(home, "processes.sqlite"));
    cleanup.push(() => poolDB.close());
    const pool = new ComputerPool({
      db: poolDB,
      computers: [
        {
          provider,
          price: { runMicros: 0, warmMinuteMicros: 0 },
          online: () => existsSync(join(machine, "control.sock")),
        },
      ],
    });
    cleanup.push(() => pool.close());
    const grant = "pilot/1/" + tree;
    const allowed = (caller: string) => caller === "person" || personal(caller);
    const processes = new NativeProcesses({
      pool,
      resources: () => ({ options, defaults: selection }),
      pollMs: 500,
      async select(caller, request) {
        if (
          !allowed(caller) ||
          request.home ||
          request.directory ||
          (request.computer && request.computer !== computer.id) ||
          (request.environmentVersion && request.environmentVersion !== environment.version) ||
          (request.tree && request.tree !== tree) ||
          (request.compute && request.compute !== selection.compute) ||
          (request.environment && request.environment !== selection.environment)
        )
          return null;
        revision = await files.head();
        return selection;
      },
      policy: (caller) => ({
        resolve: () => (allowed(caller) ? { tree, environment, profile, grant, revision } : null),
        current: (op) => allowed(caller) && op.target.grant === grant && op.target.tree === tree,
      }),
      canHandOff: (thread) => personal(thread),
    });
    cleanup.push(() => processes.close());
    return {
      selection,
      processes,
      close,
      accept: (b) =>
        !b.compute &&
        !b.environment &&
        !b.children &&
        (!b.tree || b.tree === tree) &&
        b.tools.every(
          (t) =>
            t === "weave_ask" ||
            t === "weave_wait_until" ||
            t.startsWith("client_") ||
            (b.tree === tree && fileRead(t)),
        ),
      services(scope) {
        return {
          session: () => null,
          ...(!scope ? { resources: () => options } : {}),
          defaults: scope ? scope.selection : selection,
          files: nativeFiles((requested) =>
            requested === tree && (!scope || (scope.active() && scope.binding.tree === tree))
              ? { id: scope ? grant + "/read" : grant, files: scope ? readonly : files, writable: !scope }
              : undefined,
          ),
        };
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
};
