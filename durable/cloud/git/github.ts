// Intentionally no generic URL, command, arbitrary ref, or credential
// lookup on the device protocol. Only this broker talks to github.com.
import { Buffer } from "node:buffer";
import { z } from "zod";
import { decode } from "../devices.ts";
import {
  GitError,
  branch,
  check,
  gitSort,
  oid,
  repository,
  treeId,
  type GitFile,
  type Remote,
  type Signature,
} from "./model.ts";
import type { Ledger } from "./ledger.ts";

const access = z.enum(["read", "write"]);
const authorize = z.strictObject({ repository, access, token: z.string().regex(/^[a-zA-Z0-9_.-]{16,512}$/) });
const scope = z.strictObject({ repository });
const description = z.object({ id: z.int().positive(), full_name: repository, default_branch: branch });
const object = z.object({ sha: oid });
const reference = z.object({ ref: z.string(), object: object.extend({ type: z.literal("commit") }) });
const treeEntry = z.object({
  path: z.string().min(1).max(4096),
  type: z.enum(["tree", "commit", "blob"]),
  mode: z.enum(["040000", "100644", "100755", "120000", "160000"]),
  sha: oid,
  size: z.int().nonnegative().optional(),
});
const tree = z.object({ sha: oid, truncated: z.boolean(), tree: z.array(treeEntry).max(100000) });
type Grant = Remote & { epoch: number; access: "read" | "write" | "revoked"; iv?: string; data?: string };
const encode = (s: string) => s.split("/").map(encodeURIComponent).join("/");
const api = "https://api.github.com/repos/";
function headers(token?: string, raw = false) {
  const h = new Headers({
    Accept: raw ? "application/vnd.github.raw+json" : "application/vnd.github+json",
    "User-Agent": "Weave-Project",
    "X-GitHub-Api-Version": "2026-03-10",
  });
  if (token) h.set("Authorization", "Bearer " + token);
  return h;
}

async function fail(response: Response): Promise<never> {
  const status = response.status;
  await response.body?.cancel();
  if (status === 429 || response.headers.get("X-RateLimit-Remaining") === "0")
    throw new GitError(
      "GitHub rate limit reached. Resume after the limit resets or configure scoped repository access.",
      true,
    );
  if (status === 401 || status === 403 || status === 404)
    throw new GitError(
      "GitHub denied access or could not find the repository or branch. Check the Project grant.",
    );
  if (status === 409 || status === 422)
    throw new GitError("GitHub refused the update. Check branch rules and the latest remote head.");
  if (status >= 300 && status < 400)
    throw new GitError("Repository moved. Confirm its current name and permissions.");
  throw new GitError("GitHub is unavailable. Retry the same request.", true);
}
async function bounded(response: Response, max: number) {
  if (!response.ok) await fail(response);
  const reader = response.body?.getReader();
  check(reader, "Missing GitHub response.");
  const parts: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.length;
      check(length <= max, "GitHub response too large. Use a Mac checkout for this repository.");
      parts.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return JSON.parse(Buffer.concat(parts, length).toString("utf8")) as unknown;
}

export class Grants {
  private db: Ledger;
  private project: string;
  private seal?: string;
  constructor(db: Ledger, project: string, seal?: string) {
    this.db = db;
    this.project = project;
    this.seal = seal;
  }
  private current() {
    return this.db.get<Grant>("grant");
  }
  epoch() {
    return this.current()?.epoch ?? 0;
  }
  status() {
    const g = this.current();
    return {
      project: this.project,
      epoch: g?.epoch ?? 0,
      repository: g?.repository ?? null,
      access: g?.access ?? null,
    };
  }
  private async key() {
    check(this.seal, "No GitHub grant sealing key.");
    const secret = decode(this.seal);
    check(secret.length === 32);
    const master = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveKey"]);
    return crypto.subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: new Uint8Array(32),
        info: new TextEncoder().encode("weave/project-github/v1/" + this.project),
      },
      master,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    );
  }
  private aad(g: Grant) {
    return new TextEncoder().encode(JSON.stringify([this.project, g.epoch, g.repository, g.id, g.access]));
  }
  async owner(method: string, data: unknown) {
    const old = this.current();
    if (method === "github/status") {
      z.strictObject({}).parse(data);
      return this.status();
    }
    if (method === "github/revoke") {
      const target = scope.parse(data);
      check(old?.repository === target.repository);
      if (old.access !== "revoked") {
        this.db.put("grant", {
          repository: old.repository,
          id: old.id,
          access: "revoked",
          epoch: old.epoch + 1,
        } satisfies Grant);
      }
      return this.status();
    }
    check(method === "github/authorize");
    const input = authorize.parse(data);
    this.permitted(input.repository, false);
    const origin = this.db.config().origin;
    check(!origin || origin.repository === input.repository);
    const reply = await fetch(api + input.repository, { headers: headers(input.token), redirect: "manual" });
    const info = description.parse(await bounded(reply, 256 << 10));
    check(info.full_name === input.repository && (!origin || origin.id === info.id));
    const g: Grant = {
      repository: input.repository,
      id: info.id,
      access: input.access,
      epoch: (old?.epoch ?? 0) + 1,
    };
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const encrypted = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: this.aad(g) },
      await this.key(),
      new TextEncoder().encode(input.token),
    );
    const current = this.db.config().origin;
    check(
      this.epoch() === g.epoch - 1 &&
        (!current || (current.id === g.id && current.repository === g.repository)),
    );
    this.db.put("grant", {
      ...g,
      iv: Buffer.from(iv).toString("base64url"),
      data: Buffer.from(encrypted).toString("base64url"),
    });
    return this.status();
  }
  private permitted(name: string, enforce = true) {
    const g = this.current();
    const origin = this.db.config().origin;
    check(
      repository.parse(name) === name &&
        (!g || g.repository === name) &&
        (!origin || origin.repository === name),
      "Choose the repository configured for this Project.",
    );
    check(
      !enforce || g?.access !== "revoked",
      "GitHub access was revoked. Ask the owner to renew this Project's grant.",
    );
    return g;
  }
  async connect(name: string, expected?: Remote | null, write = false) {
    const grant = this.permitted(name);
    check(
      !write || grant?.access === "write",
      "Pushing requires a write grant for this Project and repository.",
    );
    const epoch = grant?.epoch ?? 0;
    const valid = () => check(this.epoch() === epoch, "GitHub access changed. Review again.");
    let token: string | undefined;
    if (grant) {
      check(grant.data && grant.iv);
      const bytes = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: decode(grant.iv), additionalData: this.aad(grant) },
        await this.key(),
        decode(grant.data),
      );
      token = new TextDecoder().decode(bytes);
    }
    valid();
    const github = new GitHub(name, valid, write, token);
    const info = await github.identify();
    check(
      (!grant || grant.id === info.id) &&
        (!expected || (expected.id === info.id && expected.repository === name)),
      "The repository identity changed. Check GitHub access.",
    );
    return { github, defaultBranch: info.default_branch, remote: { repository: name, id: info.id } };
  }
}

export class GitHub {
  private repo: string;
  private token?: string;
  private write: boolean;
  valid: () => void;
  constructor(name: string, valid: () => void, write: boolean, token?: string) {
    this.repo = repository.parse(name);
    this.token = token;
    this.write = write;
    this.valid = valid;
  }
  private async send(path: string, options?: { body?: object; patch?: boolean; raw?: boolean }) {
    const h = headers(this.token, options?.raw);
    if (options?.body) {
      check(this.write && this.token);
      h.set("Content-Type", "application/json");
    }
    this.valid();
    const result = await fetch(api + this.repo + path, {
      method: options?.body ? (options.patch ? "PATCH" : "POST") : "GET",
      headers: h,
      redirect: "manual",
      body: options?.body ? JSON.stringify(options.body) : undefined,
    });
    this.valid();
    return result;
  }
  async identify() {
    const info = description.parse(await bounded(await this.send(""), 256 << 10));
    check(info.full_name === this.repo, "GitHub returned a different repository.");
    return info;
  }
  async ref(name: string) {
    const ref = "heads/" + encode(branch.parse(name));
    const response = await this.send("/git/ref/" + ref);
    if (response.status === 404) {
      await response.body?.cancel();
      return null;
    }
    const result = reference.parse(await bounded(response, 65536));
    check(result.ref === "refs/heads/" + name, "GitHub returned a different branch.");
    return result.object.sha;
  }
  async descendant(from: string, to: string) {
    if (from === to) return true;
    const item = await bounded(
      await this.send("/compare/" + oid.parse(from) + "..." + oid.parse(to) + "?per_page=1&page=2"),
      4 << 20,
    );
    const result = z.object({ status: z.string(), merge_base_commit: object }).parse(item);
    return result.status === "ahead" && result.merge_base_commit.sha === from;
  }
  async source(head: string) {
    const raw = await bounded(await this.send("/git/commits/" + oid.parse(head)), 2 << 20);
    const commit = object.extend({ tree: object }).parse(raw);
    check(commit.sha === head);
    const response = await bounded(
      await this.send("/git/trees/" + commit.tree.sha + "?recursive=1"),
      12 << 20,
    );
    const listing = tree.parse(response);
    check(
      listing.sha === commit.tree.sha && !listing.truncated,
      "GitHub returned a partial tree. Use a local checkout.",
    );
    const files: GitFile[] = [];
    for (const entry of listing.tree) {
      check(
        !entry.path.includes("\0") &&
          entry.path.isWellFormed() &&
          entry.path.split("/").length <= 128 &&
          entry.path.split("/").every((n) => n && n !== "." && n !== ".."),
        "Invalid Git tree entry.",
      );
      if (entry.mode === "040000") {
        check(entry.type === "tree");
        continue;
      }
      check(
        entry.mode === "160000" ? entry.type === "commit" : entry.type === "blob" && entry.size !== undefined,
      );
      files.push({ path: entry.path, oid: entry.sha, size: entry.size ?? 0, mode: entry.mode });
    }
    check(
      treeId(files) === listing.sha,
      "GitHub tree verification failed. Check for unsupported empty subtrees.",
    );
    return { tree: listing.sha, files: files.sort(gitSort) };
  }
  async blob(id: string) {
    const response = await this.send("/git/blobs/" + oid.parse(id), { raw: true });
    if (!response.ok) await fail(response);
    check(response.body);
    return response.body;
  }
  async archive(commit: string) {
    const response = await this.send("/tarball/" + oid.parse(commit));
    // The short-lived signed target is an opaque capability. Never attach
    // the API credential to it or accept a further redirect.
    if (response.status !== 302) await fail(response);
    const url = new URL(response.headers.get("location") ?? "");
    await response.body?.cancel();
    check(
      url.origin === "https://codeload.github.com" &&
        !url.username &&
        !url.password &&
        url.pathname.toLowerCase().startsWith("/" + this.repo + "/"),
      "Unexpected GitHub archive host.",
    );
    this.valid();
    const archive = await fetch(url, { redirect: "manual", headers: { "User-Agent": "Weave-Project" } });
    this.valid();
    if (!archive.ok) await fail(archive);
    check(archive.body);
    return archive.body;
  }
  async streamBlob(body: ReadableStream<Uint8Array>) {
    check(this.write && this.token);
    const h = headers(this.token);
    h.set("Content-Type", "application/json");
    this.valid();
    const response = await fetch(api + this.repo + "/git/blobs", {
      method: "POST",
      headers: h,
      redirect: "manual",
      body,
    });
    this.valid();
    return object.parse(await bounded(response, 65536)).sha;
  }
  async createBlob(bytes: Uint8Array) {
    const response = await this.send("/git/blobs", {
      body: { content: Buffer.from(bytes).toString("base64"), encoding: "base64" },
    });
    return object.parse(await bounded(response, 65536)).sha;
  }
  async createTree(
    base: string | null,
    items: { path: string; mode: string; type: "blob"; sha: string | null }[],
  ) {
    const response = await this.send("/git/trees", {
      body: { ...(base && { base_tree: oid.parse(base) }), tree: items },
    });
    return object.parse(await bounded(response, 12 << 20)).sha;
  }
  async createCommit(input: {
    tree: string;
    parent: string | null;
    author: Signature;
    seconds: number;
    message: string;
  }) {
    const author = {
      ...input.author,
      date: new Date(input.seconds * 1000).toISOString().replace(".000Z", "Z"),
    };
    const response = await this.send("/git/commits", {
      body: {
        tree: input.tree,
        parents: input.parent ? [input.parent] : [],
        message: input.message + "\n",
        author,
        committer: author,
      },
    });
    return object.parse(await bounded(response, 256 << 10)).sha;
  }
  async update(name: string, id: string, create: boolean) {
    const ref = "heads/" + encode(branch.parse(name));
    const result = await this.send(create ? "/git/refs" : "/git/refs/" + ref, {
      patch: !create,
      body: create ? { ref: "refs/heads/" + name, sha: oid.parse(id) } : { sha: oid.parse(id), force: false },
    });
    const updated = reference.parse(await bounded(result, 65536));
    check(
      updated.ref === "refs/heads/" + name && updated.object.sha === id,
      "GitHub did not confirm the requested branch.",
    );
  }
}
