// Owner-only preview and exact approved overlay. Read the source directory
// without changing it. No source bytes leave the Mac during preview.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join, sep } from "node:path";
import { z } from "zod";
import { generatedDirectory, privateName } from "../../pandofs/paths.ts";
import { allowed } from "../../pandofs/cloud/path.ts";
import { blockSize } from "../../compute/engine/sprites/stream.ts";
import {
  entry,
  hash,
  manifest,
  compare,
  sha,
  ManifestHash,
  DirectoryPage,
  type Entry,
} from "../cloud/replica/store.ts";
import { treeStatus } from "./tree-backup.ts";

type Call = (method: string, data?: object) => Promise<unknown>;
const baseSchema = treeStatus.omit({ tree: true });
const page = z.strictObject({ files: z.array(entry).max(512), next: z.string().max(8192).nullable() });
const progress = z.strictObject({
  at: z.int().nonnegative(),
  previous: hash.nullable(),
  parts: z.array(hash).max(64),
  approval: z.string(),
});
const final = z.union([
  z.strictObject({ kind: z.literal("published"), head: baseSchema }),
  z.strictObject({ kind: z.literal("conflict") }),
]);
const hardLimit = 256 << 20;

export class ImportError extends Error {}
function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new ImportError(message);
}

function openFile(root: string, path: string) {
  const name = join(root, path);
  check(
    allowed(path) && realpathSync(name) === name,
    "A source path changed or follows a link. Review the directory.",
  );
  const fd = openSync(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd, { bigint: true });
    check(
      before.isFile() && before.nlink === 1n && before.size <= BigInt(hardLimit),
      "Import requires ordinary files with one link, up to 256 MiB per file.",
    );
    const id = createHash("sha256");
    const size = Number(before.size);
    const executable = !!(before.mode & 0o111n);
    let offset = 0;
    return {
      size,
      executable,
      next() {
        const bytes = Buffer.alloc(Math.min(blockSize, size - offset));
        let at = 0;
        while (at < bytes.length) {
          const n = readSync(fd, bytes, at, bytes.length - at, null);
          check(n > 0, "A source file changed during import.");
          at += n;
        }
        offset += bytes.length;
        id.update(bytes);
        return bytes;
      },
      end() {
        const after = fstatSync(fd, { bigint: true });
        const current = lstatSync(name, { bigint: true });
        check(
          offset === size &&
            current.ino === before.ino &&
            current.dev === before.dev &&
            before.ctimeNs === after.ctimeNs &&
            current.ctimeNs === before.ctimeNs &&
            realpathSync(name) === name,
          "The source changed during import. Preview again.",
        );
        return id.digest("hex");
      },
      close: () => closeSync(fd),
    };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function scan(root: string) {
  const tracked = existsSync(join(root, ".git"));
  const selected = tracked
    ? new Set(
        execFileSync(
          "git",
          ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "ls-files", "--cached", "-z"],
          {
            cwd: root,
            encoding: "utf8",
            maxBuffer: 128 << 20,
            env: {
              PATH: process.env.PATH,
              GIT_OPTIONAL_LOCKS: "0",
              GIT_CONFIG_NOSYSTEM: "1",
              GIT_CONFIG_GLOBAL: "/dev/null",
              GIT_NO_LAZY_FETCH: "1",
              GIT_TERMINAL_PROMPT: "0",
              GIT_ALLOW_PROTOCOL: "",
            },
          },
        )
          .split("\0")
          .filter(Boolean),
      )
    : undefined;
  const files: Entry[] = [];
  const chunks = new Map<string, string[]>();
  let bytesSelected = 0;
  const skipped: string[] = [];
  const visit = (prefix: string) => {
    const d = join(root, prefix.slice(0, -1));
    check(realpathSync(d) === d, "A directory path changed. Preview again.");
    for (const raw of readdirSync(d, { encoding: "buffer" })) {
      const name = raw.toString("utf8");
      check(raw.equals(Buffer.from(name)), "A source path does not use UTF-8.");
      const path = prefix + name;
      if (privateName(name)) {
        skipped.push(path);
        continue;
      }
      const info = lstatSync(join(root, path));
      if (info.isDirectory()) {
        if (generatedDirectory(name)) {
          skipped.push(path + "/");
          continue;
        }
        if (selected?.has(path)) throw new ImportError("Git submodules need a separate import.");
        if (prefixes && !prefixes.has(path)) continue;
        check(allowed(path), "Unsupported directory in source.");
        visit(path + "/");
        continue;
      }
      if (selected && !selected.has(path)) continue;
      check(info.isFile() && allowed(path), "Unsupported file or link in source. Review before importing.");
      const reader = openFile(root, path);
      try {
        bytesSelected += reader.size;
        check(
          files.length < 131072 && bytesSelected <= 32 * 2 ** 30,
          "Selection exceeds private storage capacity.",
        );
        const parts: string[] = [];
        for (let offset = 0; offset < reader.size; offset += blockSize) {
          const bytes = reader.next();
          if (reader.size > blockSize) parts.push(sha(bytes));
        }
        if (parts.length) chunks.set(path, parts);
        files.push({ path, size: reader.size, id: reader.end(), executable: reader.executable });
      } finally {
        reader.close();
      }
    }
  };
  const prefixes = selected ? new Set<string>() : null;
  if (selected)
    for (const p of selected) {
      let index = p.lastIndexOf("/");
      while (index > 0) {
        const prefix = p.slice(0, index);
        if (prefixes!.has(prefix)) break;
        prefixes!.add(prefix);
        index = p.lastIndexOf("/", index - 1);
      }
    }
  visit("");
  files.sort((a, b) => compare(a.path, b.path));
  const summary = new ManifestHash();
  for (const f of files) summary.add(f);
  check(files.length > 0, "No eligible files in the source directory.");
  return { tracked, files, skipped, digest: summary.digest(), bytes: summary.bytes, chunks };
}

export async function importTree(
  directory: string,
  confirmation: string | undefined,
  receipts: string,
  call: Call,
  origin = "local",
) {
  const root = realpathSync(directory);
  check(root !== sep && lstatSync(directory).isDirectory(), "Choose a project directory.");
  const source = scan(root);
  const { revision, revisionId } = confirmation
    ? parseConfirmation(confirmation)
    : treeStatus.parse(await call("tree/status"));
  const base = { revision, revisionId };
  const identity = sha(
    JSON.stringify(["overlay-v1", origin, "working", root, source.tracked, base, source.digest]),
  );
  const approval = revision + "." + revisionId + "." + identity;
  check(
    confirmation === undefined || confirmation === approval,
    "Source or approval changed. Review a new preview.",
  );
  const rpc = (input: object) => call("tree/import", { ...input, base });
  const existing = new Map<string, Entry>();
  await manifest(
    { manifest: async ({ cursor }) => page.parse(await rpc({ kind: "manifest", cursor })) },
    { base },
    async (entries) => {
      for (const f of entries) existing.set(f.path, f);
    },
  );
  const queue = source.files.filter((f) => {
    const old = existing.get(f.path);
    return !old || old.id !== f.id || old.executable !== f.executable;
  });
  // Overlay never deletes a path to make a file/directory collision fit.
  // Reject impossible selections before sending any file contents.
  const selected = new Map(existing);
  for (const item of queue) selected.set(item.path, item);
  const directories = new Set<string>();
  let total = 0;
  for (const item of selected.values()) {
    total += item.size;
    let prefix = item.path;
    while (prefix.includes("/")) {
      prefix = prefix.slice(0, prefix.lastIndexOf("/"));
      if (directories.has(prefix)) break;
      check(
        !selected.has(prefix),
        "A file and directory would share a path. Resolve the collision before importing.",
      );
      directories.add(prefix);
    }
  }
  check(
    total <= 32 * 2 ** 30 && selected.size <= 131072 && selected.size + directories.size <= 262144,
    "The combined Working Tree exceeds private storage capacity.",
  );
  const summary = {
    revision,
    revisionId,
    files: source.files.length,
    bytes: source.bytes,
    changed: queue.length,
    uploadBytes: queue.reduce((sum, f) => sum + (existing.get(f.path)?.id === f.id ? 0 : f.size), 0),
    replaced: queue.filter((f) => existing.has(f.path)).length,
  };
  if (!confirmation)
    return {
      ...summary,
      selection: source.tracked ? "Git tracked working files" : "ordinary folder",
      approval,
      skipped: source.skipped,
      entries: queue.map(({ path, size, executable }) => ({
        path,
        size,
        executable,
        action: existing.has(path) ? "replace" : "add",
      })),
    };
  if (!queue.length) return { ...summary, unchanged: true };

  const operation = "import-" + identity;
  mkdirSync(receipts, { recursive: true, mode: 0o700 });
  const folder = lstatSync(receipts);
  check(
    folder.isDirectory() && folder.uid === process.getuid?.() && !(folder.mode & 0o077),
    "Private import receipts required.",
  );
  const name = join(receipts, identity + ".json");
  let state: z.infer<typeof progress> = { approval, at: 0, previous: null, parts: [] };
  const save = () => {
    const tmp = name + "." + crypto.randomUUID();
    writeFileSync(tmp, JSON.stringify(state), { mode: 0o600, flag: "wx", flush: true });
    renameSync(tmp, name);
  };
  if (existsSync(name)) {
    const fd = openSync(name, constants.O_NOFOLLOW | constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      check(
        info.isFile() && info.size < 16384 && !(info.mode & 0o077) && info.uid === process.getuid?.(),
        "Invalid import receipt.",
      );
      state = progress.parse(JSON.parse(readFileSync(fd, "utf8")));
      check(
        state.approval === approval &&
          state.at <= queue.length &&
          (state.at === 0) === (state.previous === null) &&
          state.parts.length <= (source.chunks.get(queue[state.at]?.path)?.length ?? 0),
        "Unexpected import receipt.",
      );
    } finally {
      closeSync(fd);
    }
  }
  while (state.at < queue.length) {
    const changes: object[] = [];
    const directories = new DirectoryPage("write");
    let total = 0;
    for (let i = state.at; i < queue.length && changes.length < 128; i++) {
      const f = queue[i];
      if (!directories.accept(f.path)) break;
      if (existing.get(f.path)?.id === f.id) {
        changes.push({ kind: "chmod", path: f.path, executable: f.executable });
        continue;
      }
      if (changes.length && total + f.size > blockSize) break;
      const reader = openFile(root, f.path);
      try {
        check(reader.size === f.size && reader.executable === f.executable, "File changed. Preview again.");
        if (f.size > blockSize) {
          const parts = state.parts;
          for (let offset = 0; offset < f.size; offset += blockSize) {
            const bytes = reader.next();
            const index = offset / blockSize;
            check(sha(bytes) === source.chunks.get(f.path)?.[index], "File changed. Preview again.");
            if (index < parts.length) continue;
            const data = bytes.toString("base64");
            const answer = await rpc({ kind: "part", operation, path: f.path, index: parts.length, data });
            parts.push(z.strictObject({ part: hash }).parse(answer).part);
            save();
          }
          changes.push({ kind: "parts", ...f, parts });
        } else {
          const data = reader.next().toString("base64");
          total += f.size;
          changes.push({ kind: "put", path: f.path, executable: f.executable, data });
        }
        check(reader.end() === f.id, "File changed. Preview again.");
      } finally {
        reader.close();
      }
      if (f.size > blockSize) break;
    }
    const next = await rpc({ kind: "stage", operation, previous: state.previous, changes });
    state = {
      at: state.at + changes.length,
      previous: z.strictObject({ token: hash }).parse(next).token,
      approval,
      parts: [],
    };
    save();
  }
  const published = final.parse(await rpc({ kind: "publish", operation, token: state.previous }));
  check(
    published.kind === "published",
    "The Working Tree changed. No overlay committed. Review a fresh preview.",
  );
  return { ...summary, operation, published: published.head };
}

function parseConfirmation(text: string) {
  const [n, revisionId, proof, ...extra] = text.split(".");
  check(!extra.length && hash.safeParse(proof).success, "Invalid preview confirmation.");
  return baseSchema.parse({ revision: Number(n), revisionId });
}
