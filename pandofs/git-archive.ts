// Weave retains exactly the selected Git base as a shallow boundary.
// No history walk, local .git directory, staged-only versions or config.
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { git, gitPack } from "./git.ts";
import { privateName } from "./paths.ts";
import type { Provenance } from "./sources.ts";

type GitReview =
  | { kind: "omitted"; excluded: string[] }
  | { kind: "shallow"; target: string; files: { path: string; object: string }[]; bytes: number };

function identifier(id: string, length: number) {
  if (id.length !== length || ![40, 64].includes(length) || !/^[a-f0-9]+$/.test(id))
    throw Error("Invalid Git identity");
  return id;
}

export async function archiveGit(
  directory: string,
  companion: string,
  provenance: Provenance,
  omissions: string[],
): Promise<GitReview | undefined> {
  if (provenance.kind === "folder") return;
  const { commit } = provenance;
  const id = (value: string) => identifier(value, commit.length);
  const target =
    provenance.kind === "git"
      ? id((await git(directory, "rev-parse", "--verify", "FETCH_HEAD")).trim())
      : commit;
  const objects = new Set([id(commit), id((await git(directory, "rev-parse", commit + "^{tree}")).trim())]);
  // An annotated tag can itself point at another tag. Never follow a
  // commit's parent or pack objects from an unrelated ref.
  for (let cursor = target; cursor !== commit;) {
    if (
      objects.has(cursor) ||
      objects.size > 32 ||
      (await git(directory, "cat-file", "-t", cursor)) !== "tag\n"
    )
      throw Error("Invalid selected tag");
    objects.add(cursor);
    const object = (await git(directory, "cat-file", "tag", cursor)).split("\n", 1)[0];
    if (!object.startsWith("object ")) throw Error("Expected a tag target");
    cursor = id(object.slice(7));
  }
  const files: { path: string; object: string }[] = [];
  const skipped = new Set(omissions);
  const excluded: string[] = [];
  for (const entry of (await git(directory, "ls-tree", "-r", "-t", "-z", commit)).split("\0")) {
    if (!entry) continue;
    const tab = entry.indexOf("\t");
    const [, type, object] = entry.slice(0, tab).split(" ");
    const path = entry.slice(tab + 1);
    if (tab < 0 || !path || !["tree", "blob"].includes(type))
      throw Error("Unsupported Git base or submodule");
    objects.add(id(object));
    if (type === "tree") continue;
    let prefix = "";
    const protectedPath = path.split("/").some((part) => {
      prefix = prefix ? prefix + "/" + part : part;
      return privateName(part) || skipped.has(prefix);
    });
    if (protectedPath) excluded.push(path);
    files.push({ path, object });
  }
  // A Git tree binds every entry. Partial archives would either disclose
  // excluded base bytes or silently change the identity of the commit.
  if (excluded.length) return { kind: "omitted", excluded };
  const pack = join(companion, "base.pack");
  await gitPack(directory, pack, [...objects].sort());
  await writeFile(join(companion, "git.json"), JSON.stringify({ version: 1, target, commit }), {
    flag: "wx",
    mode: 0o600,
  });
  return { kind: "shallow", target, files, bytes: (await stat(pack)).size };
}

// The snapshot already contains the requested working bytes. Populate a
// fresh Git index from the original commit without checking out any files.
export async function restoreGit(directory: string, companion: string, provenance: Provenance) {
  if (provenance.kind === "folder") throw Error("This import has no Git base");
  const receipt = JSON.parse(
    await readFile(join(companion, "git.json"), "utf8").catch(() => {
      throw Error("Git base omitted from this import");
    }),
  );
  const { commit, ref } = provenance;
  if (receipt.version !== 1 || receipt.commit !== commit) throw Error("Different Git base");
  identifier(commit, commit.length);
  const target = identifier(receipt.target, commit.length);
  const local = join(directory, ".git");
  // Exclusive creation also refuses an intervening directory or symlink.
  await mkdir(local, { mode: 0o700 });
  await git(
    directory,
    "init",
    "--quiet",
    "--template=",
    "--object-format=" + (commit.length === 40 ? "sha1" : "sha256"),
  );
  await writeFile(join(local, "shallow"), commit + "\n", { flag: "wx", mode: 0o600 });
  await gitPack(directory, join(companion, "base.pack"));
  if ((await git(directory, "rev-parse", "--verify", target + "^{commit}")).trim() !== commit)
    throw Error("Changed Git target");
  await git(directory, "update-ref", "refs/weave/import", target);
  if (ref.startsWith("refs/heads/") || ref.startsWith("refs/tags/")) {
    await git(directory, "check-ref-format", ref);
    await git(directory, "update-ref", ref, target);
  }
  if (ref.startsWith("refs/heads/")) await git(directory, "symbolic-ref", "HEAD", ref);
  else await git(directory, "update-ref", "--no-deref", "HEAD", commit);
  await git(directory, "read-tree", commit);
  await git(directory, "fsck", "--strict", "--full", "--no-reflogs");
}
