// Remote Git writes are reachable only from an approved push. Upload
// immutable objects first. Move the exact ref last and re-read it before
// recording success, including after a lost reply.
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import type { Store } from "../replica/store.ts";
import { changedGitFiles, contents, selection } from "./files.ts";
import {
  GitError,
  check,
  gitObject,
  materialized,
  type Commit,
  type GitFile,
  type Operation,
  type Step,
} from "./model.ts";
import type { GitHub } from "./github.ts";
import type { Ledger } from "./ledger.ts";
import type { GitResult } from "../../../protocol/thread/v2.ts";

function stream(store: Store, commit: Commit, file: GitFile) {
  check(file.id);
  let offset = 0;
  const digest = createHash("sha256");
  const git = gitObject("blob", file.size);
  const ref = selection(commit);
  const { id, path, size } = file;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (offset === 0) controller.enqueue(Buffer.from('{"encoding":"base64","content":"'));
      // A multiple of three keeps the base64 concatenation canonical.
      const length = Math.min(3 << 20, size - offset);
      const [item] = await store.readFiles({ ...ref, requests: [{ id, path, offset, length }] });
      check(
        item?.id === id &&
          item.path === path &&
          item.size === size &&
          item.offset === offset &&
          item.bytes.length === length,
      );
      offset += length;
      digest.update(item.bytes);
      git.update(item.bytes);
      controller.enqueue(Buffer.from(Buffer.from(item.bytes).toString("base64")));
      if (offset === size) {
        check(digest.digest("hex") === id && git.digest("hex") === file.oid);
        controller.enqueue(Buffer.from('"}'));
        controller.close();
      }
    },
  });
}

async function upload(github: GitHub, store: Store, commit: Commit, file: GitFile) {
  const oid =
    file.size > 4 << 20
      ? await github.streamBlob(stream(store, commit, file))
      : await github.createBlob(await contents(store, selection(commit), materialized(file)));
  check(oid === file.oid, "GitHub returned a different file object. The branch has not moved.");
}

export async function pushPage(
  db: Ledger,
  store: Store,
  op: Operation,
  step: Step,
  github: GitHub,
): Promise<GitResult | null> {
  const r = op.review,
    done = step.commit ?? 0;
  check(r.intent === "push" && r.target);
  const tip = await github.ref(r.branch);
  if (tip === r.target && step.remoteUpdate) return null;
  check(tip === op.expected, "The remote branch changed. No force push was attempted.");
  const id = op.sequence[done];
  if (id) {
    const c = db.commit(id);
    check(c.local && c.author && c.seconds && c.message);
    const before = db.snapshot(c.parent),
      after = db.snapshot(id);
    const work = changedGitFiles(before, after);
    const changed = work.filter((w) => w.after && w.after.oid !== w.before?.oid);
    let n = 0;
    while (step.index < changed.length && n++ < 5) {
      const file = changed[step.index].after!;
      await upload(github, store, c, file);
      step.index++;
      db.checkpoint(step);
      if (file.size > 4 << 20) break;
    }
    if (step.index === changed.length) {
      const base = c.parent ? db.commit(c.parent).tree : null;
      const root = await github.createTree(
        base,
        work.map(({ row, after, before }) => ({
          type: "blob",
          path: row.path,
          mode: (after ?? before!).mode,
          sha: after?.oid ?? null,
        })),
      );
      check(root === c.tree, "The GitHub tree differs from the approved commit. No branch update was sent.");
      const sha = await github.createCommit({
        tree: root,
        parent: c.parent,
        author: c.author,
        seconds: c.seconds,
        message: c.message,
      });
      check(sha === id, "The GitHub commit differs from the approved commit. No branch update was sent.");
      step.commit = done + 1;
      step.index = 0;
      db.checkpoint(step);
    }
    return step.index
      ? {
          kind: "progress",
          approval: r.approval,
          phase: "Uploading files for commit " + (done + 1),
          completed: step.index,
          total: changed.length,
        }
      : {
          kind: "progress",
          approval: r.approval,
          phase: "Uploading Git commits",
          completed: step.commit ?? 0,
          total: r.commits,
        };
  }
  check((await store.current()).revisionId === r.base.revisionId, "Files changed. Review the push again.");
  github.valid();
  step.remoteUpdate = true;
  db.checkpoint(step);
  await db.storage.sync();
  let rejected: unknown;
  try {
    await github.update(r.branch, r.target, op.expected === null);
  } catch (error) {
    rejected = error;
  }
  const confirmed = await github.ref(r.branch);
  if (confirmed !== r.target) {
    if (rejected instanceof GitError && !rejected.retryable) {
      step.remoteUpdate = false;
      db.checkpoint(step);
      throw rejected;
    }
    throw new GitError("The branch update is unconfirmed. Resume this push to check GitHub.", true);
  }
  return null;
}
