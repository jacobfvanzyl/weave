// Real Git objects and references, with only the GitHub HTTP boundary
// replaced. All paths, identities, credentials and bytes are synthetic.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { Response } from "miniflare";
import { privateTree, bootstrap } from "./private.ts";
import { pair } from "./client.ts";
import type { GitAction, GitResult, TreeAction } from "../../../protocol/thread/v2.ts";

type Change = { path: string; mode: string; sha: string | null };
type Author = { name: string; email: string; date: string };
export function githubFixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "weave-local-git-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const env = {
    HOME: dir,
    PATH: "/usr/bin:/bin",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ALLOW_PROTOCOL: "",
    GIT_NO_LAZY_FETCH: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
  const git = (args: string[], input: Buffer | string = "", options: Record<string, string> = {}) =>
    execFileSync("/usr/bin/git", ["-c", "core.hooksPath=/dev/null", ...args], {
      cwd: dir,
      env: { ...env, ...options },
      input,
      maxBuffer: 64 << 20,
      stdio: ["pipe", "pipe", "pipe"],
    });
  const text = (...args: string[]) => git(args).toString().trim();
  text("init", "--bare", "-q", "-b", "main");
  const blob = (value: string | Buffer) => {
    // A large synchronous stdin pipe can stall both Node and Git on macOS.
    // Hash the exact bytes in the fixture's private directory, without
    // applying path-dependent Git attributes or clean filters.
    const file = join(dir, "fixture-blob");
    writeFileSync(file, value, { flag: "wx", mode: 0o600 });
    try {
      return text("hash-object", "-w", "--no-filters", "--", file);
    } finally {
      rmSync(file);
    }
  };
  const tree = (base: string | null, changes: Change[]) => {
    text("read-tree", base ?? "--empty");
    const input = changes
      .map((c) =>
        c.sha === null
          ? "0 " + "0".repeat(40) + "\t" + c.path + "\0"
          : c.mode + " " + c.sha + "\t" + c.path + "\0",
      )
      .join("");
    git(["update-index", "-z", "--index-info"], input);
    return text("write-tree");
  };
  const commit = (root: string, parent: string | null, message: string, author: Author) => {
    const vars: Record<string, string> = {};
    for (const prefix of ["GIT_AUTHOR_", "GIT_COMMITTER_"]) {
      vars[prefix + "NAME"] = author.name;
      vars[prefix + "EMAIL"] = author.email;
      vars[prefix + "DATE"] = author.date;
    }
    return git(["commit-tree", root, ...(parent ? ["-p", parent] : [])], message, vars)
      .toString()
      .trim();
  };
  const ref = (name: string) => "refs/heads/" + name;
  function tip(name = "main") {
    try {
      return text("rev-parse", "--verify", ref(name));
    } catch {
      return null;
    }
  }
  function save(
    input: Record<string, string | Buffer | null>,
    branch = "main",
    exec: string[] = [],
    link: string[] = [],
  ) {
    const parent = tip(branch);
    const root = tree(
      parent,
      Object.entries(input).map(([path, data]) => ({
        path,
        mode: exec.includes(path) ? "100755" : link.includes(path) ? "120000" : "100644",
        sha: data === null ? null : blob(data),
      })),
    );
    const id = commit(root, parent, "test\n", {
      name: "Fixture",
      email: "fixture@example.invalid",
      date: "2026-01-01T00:00:00Z",
    });
    text("update-ref", ref(branch), id);
    return id;
  }
  const token = randomBytes(24).toString("hex");
  const repo = "test/fixtures";
  const state = {
    private: false,
    repoId: 775,
    offline: false,
    loseUpdate: false,
    mutateBeforeUpdate: false,
    redirect: false,
    truncated: false,
    denied: false,
    blobMismatch: false,
    archives: 0,
    blobReads: 0,
    refWrites: 0,
    uploads: 0,
    calls: 0,
    errors: [] as string[],
  };
  const setup: NonNullable<Parameters<typeof privateTree>[1]> = (_, dev) => {
    dev.outboundService = {
      type: "fetcher",
      async handler(req) {
        try {
          state.calls++;
          const url = new URL(req.url);
          if (state.offline) return new Response(null, { status: 503 });
          if (url.hostname === "codeload.github.com") {
            assert.equal(req.headers.get("authorization"), null);
            assert.match(url.pathname, /^\/test\/fixtures\/legacy.tar.gz\/[0-9a-f]{40}$/);
            state.archives++;
            const rev = url.pathname.split("/").at(-1)!;
            return new Response(git(["archive", "--format=tar.gz", "--prefix=project/", rev]));
          }
          assert.equal(url.hostname, "api.github.com");
          assert.ok(url.pathname.startsWith("/repos/" + repo));
          const path = decodeURIComponent(url.pathname.slice(("/repos/" + repo).length));
          const auth = req.headers.get("authorization");
          if (state.denied || ((state.private || req.method !== "GET") && auth !== "Bearer " + token))
            return new Response(null, { status: 403 });
          if (auth !== null) assert.equal(auth, "Bearer " + token);
          if (path === "")
            return Response.json({ full_name: repo, id: state.repoId, default_branch: "main" });
          const get = path.match(/^\/git\/ref\/heads\/(.+)$/);
          if (get) {
            const sha = tip(get[1]);
            return sha
              ? Response.json({ ref: ref(get[1]), object: { type: "commit", sha } })
              : new Response(null, { status: 404 });
          }
          const compare = path.match(/^\/compare\/([a-f0-9]+)\.\.\.([a-f0-9]+)$/);
          if (compare) {
            const sha = text("merge-base", compare[1], compare[2]);
            return Response.json({
              status: sha === compare[1] ? "ahead" : "diverged",
              merge_base_commit: { sha },
            });
          }
          const id = path.split("/").at(-1)!;
          if (req.method === "GET") {
            if (path.startsWith("/git/commits/"))
              return Response.json({ sha: id, tree: { sha: text("rev-parse", id + "^{tree}") } });
            if (path.startsWith("/git/trees/")) {
              assert.equal(url.searchParams.get("recursive"), "1");
              const files = text("ls-tree", "-rlz", id).split("\0").filter(Boolean);
              return Response.json({
                sha: id,
                truncated: state.truncated,
                tree: files.map((row) => {
                  const [meta, name] = row.split("\t");
                  const [mode, type, sha, size] = meta.trim().split(/ +/);
                  return { path: name, mode, type, sha, size: Number(size) };
                }),
              });
            }
            if (path.startsWith("/git/blobs/")) {
              state.blobReads++;
              return new Response(state.blobMismatch ? Buffer.from("wrong") : git(["cat-file", "blob", id]));
            }
            if (path.startsWith("/tarball/")) {
              const dest = state.redirect ? "outside.invalid" : "codeload.github.com";
              return new Response(null, {
                status: 302,
                headers: {
                  location: "https://" + dest + "/" + repo + "/legacy.tar.gz/" + id + "?grant=temporary",
                },
              });
            }
          } else {
            const data = (await req.json()) as Record<string, any>;
            state.uploads++;
            if (path === "/git/blobs") {
              assert.equal(data.encoding, "base64");
              return Response.json({ sha: blob(Buffer.from(data.content, "base64")) });
            }
            if (path === "/git/trees") return Response.json({ sha: tree(data.base_tree ?? null, data.tree) });
            if (path === "/git/commits") {
              assert.deepEqual(data.author, data.committer);
              const sha = commit(data.tree, data.parents[0] ?? null, data.message, data.author);
              return Response.json({ sha });
            }
            if (path === "/git/refs" || path.startsWith("/git/refs/heads/")) {
              const name =
                path === "/git/refs"
                  ? data.ref.slice("refs/heads/".length)
                  : path.slice("/git/refs/heads/".length);
              if (state.mutateBeforeUpdate) {
                state.mutateBeforeUpdate = false;
                save({ race: "concurrent" }, name);
              }
              const prior = tip(name);
              if (path === "/git/refs") {
                assert.equal(req.method, "POST");
                if (prior) return new Response(null, { status: 422 });
              } else {
                assert.equal(req.method, "PATCH");
                assert.equal(data.force, false);
                if (!prior || text("merge-base", prior, data.sha) !== prior)
                  return new Response(null, { status: 422 });
              }
              text("update-ref", ref(name), data.sha);
              state.refWrites++;
              if (state.loseUpdate) {
                state.loseUpdate = false;
                return new Response(null, { status: 503 });
              }
              return Response.json({ ref: ref(name), object: { type: "commit", sha: data.sha } });
            }
          }
          throw Error("Unexpected GitHub request");
        } catch (e) {
          state.errors.push(e instanceof Error ? e.message.slice(0, 120) : "error");
          return new Response(null, { status: 500 });
        }
      },
    };
  };
  t.after(() => assert.deepEqual(state.errors, []));
  return { setup, repo, token, state, save, tip, gitBytes: git, text };
}

export async function gitFixture(t: TestContext) {
  const fixture = githubFixture(t);
  const p = await privateTree(t, fixture.setup);
  await p.operator("tree/initialize", bootstrap);
  const mac = await pair(p),
    tablet = await pair(p);
  async function create(name: string) {
    const result = await mac.catalog({ kind: "createProject", key: name, name });
    assert.equal(result.kind, "project");
    return result.project.id;
  }
  const id = await create("Primary");
  async function git(action: GitAction, project = id, device = mac) {
    const response = await device.catalog({ kind: "projectGit", project, action });
    assert.ok(response.kind === "projectGit" && response.project === project);
    assert.ok(!JSON.stringify(response).includes(fixture.token));
    return response.result;
  }
  async function apply(approval: string, device = tablet) {
    for (let i = 0; i < 100; i++) {
      const result = await git({ kind: "apply", approval }, id, device);
      if (result.kind !== "progress") return result;
    }
    throw Error("Operation did not finish.");
  }
  async function done(preview: GitResult) {
    assert.equal(preview.kind, "review", JSON.stringify(preview).slice(0, 220));
    const result = await apply(preview.review.approval);
    assert.equal(result.kind, "done", JSON.stringify(result));
    assert.deepEqual(await apply(preview.review.approval), result);
    return result;
  }
  async function files(action: TreeAction) {
    const result = await tablet.catalog({ kind: "projectTree", project: id, action });
    assert.equal(result.kind, "tree");
    return result.result;
  }
  async function read(path: string) {
    const result = await files({ kind: "read", path });
    assert.equal(result.kind, "read");
    return atob(result.data);
  }
  async function write(path: string, text: string) {
    const before = await files({ kind: "list" });
    assert.equal(before.kind, "list");
    const result = await files({
      kind: "write",
      path,
      expected: before.revision,
      key: randomBytes(12).toString("hex"),
      data: btoa(text),
    });
    assert.equal(result.kind, "saved");
    return result.revision;
  }
  async function status() {
    const result = await git({ kind: "status" });
    assert.equal(result.kind, "status");
    return result;
  }
  const grant = (access = "read", project = id) =>
    p.operator("github/authorize", { project, repository: fixture.repo, token: fixture.token, access });
  return { ...fixture, p, id, mac, tablet, grant, create, git, apply, done, files, read, write, status };
}
