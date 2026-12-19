import { randomUUID } from "node:crypto";
import type { GitAction, GitRef, GitResult, GitRevision, GitReview } from "../../../protocol/thread/v2.ts";
import { sha, type Store } from "../replica/store.ts";
import { changedGitFiles, diff, differences, incoming, list } from "./files.ts";
import {
  active,
  check,
  selected,
  type Config,
  type GitFile,
  type Intent,
  type Operation,
  type Work,
} from "./model.ts";
import type { Ledger } from "./ledger.ts";
import type { Grants } from "./github.ts";

export const total = (r: GitReview) => r.additions + r.replacements + r.kept + r.deletions + r.excluded;
const lines = 80;
function page(work: Work[], count: number, offset: number) {
  check(offset === 0 || offset < count, "This review page no longer exists.");
  const entries = work.slice(0, lines).map((w) => w.row);
  return { entries, next: offset + entries.length < count ? offset + entries.length : null };
}
export function review(db: Ledger, approval: string, offset: number): GitResult {
  const { review } = db.proposal(approval);
  return { kind: "review", review, ...page(db.work(approval, offset, lines), total(review), offset) };
}

export function sequence(db: Ledger, ref: GitRef) {
  const ids: string[] = [];
  let oid = ref.head;
  while (oid && oid !== ref.upstream) {
    const commit = db.commit(oid);
    if (!commit.local) break;
    ids.push(oid);
    oid = commit.parent;
    check(ids.length <= 16384, "Local history is too long to publish in one review.");
  }
  check(!ref.upstream || oid === ref.upstream, "The remote is outside this branch history.");
  return ids.reverse();
}

export async function inspect(
  db: Ledger,
  store: Store,
  grants: Grants,
  action: Extract<GitAction, { kind: "diff" | "status" }>,
  base: GitRevision,
): Promise<GitResult> {
  const config = db.config(),
    branch = active(config);
  const old = db.snapshot(branch.head);
  const local = await list(store, { base });
  const work = differences(old, local);
  if (action.kind === "diff") {
    check(branch.head === action.head, "The current branch changed. Refresh Git.");
    const item = work.find((w) => w.row.path === action.path);
    check(item, "The file is no longer changed. Refresh Git.");
    return diff(store, branch.head ? db.commit(branch.head) : undefined, base, item);
  }
  const offset = action.offset ?? 0;
  const grant = grants.status();
  return {
    kind: "status",
    summary: {
      base,
      branch,
      branches: config.refs,
      repository: config.origin?.repository ?? grant.repository,
      linked: !!config.origin,
      access: grant.access ?? (config.origin ? "public" : "local"),
      changes: work.length,
      ahead: sequence(db, branch).length,
      pending: config.pending,
      author: config.author?.name ?? null,
      email: config.author?.email ?? null,
    },
    ...page(work.slice(offset, offset + lines), work.length, offset),
  };
}

function counts(review: GitReview, work: Work[]) {
  for (const { row } of work) {
    switch (row.action) {
      case "add":
        review.additions++;
        break;
      case "delete":
        review.deletions++;
        break;
      case "exclude":
        review.excluded++;
        break;
      case "keep":
        review.kept++;
        break;
      default:
        review.replacements++;
    }
    if (row.action === "replace" || row.action === "add") review.bytes += row.size;
  }
}

function unique(config: Config, name: string) {
  check(config.refs.length < 256, "This Project already has 256 local branches.");
  check(
    !config.refs.some(
      (r) => r.name === name || r.name.startsWith(name + "/") || name.startsWith(r.name + "/"),
    ),
    "A local Git branch already uses this name or prefix.",
  );
}

export async function plan(
  db: Ledger,
  store: Store,
  grants: Grants,
  project: string,
  request: Intent,
  base: GitRevision,
): Promise<GitResult> {
  const config = db.config(),
    branch = active(config);
  check(!config.pending, "Resume or discard the pending Git operation first.");
  const head = branch.head;
  const before = db.snapshot(head);
  const local = await list(store, { base });
  let files: GitFile[] = [];
  let work = differences(before, local);
  const r: GitReview = {
    approval: "",
    intent: request.kind,
    branch: branch.name,
    repository: config.origin?.repository ?? null,
    current: head,
    target: null,
    base,
    keepLocal: request.kind === "github" && !!request.keepLocal,
    message: "",
    author: null,
    email: null,
    additions: 0,
    replacements: 0,
    deletions: 0,
    excluded: 0,
    kept: 0,
    bytes: 0,
    commits: 0,
  };
  const op: Operation = {
    version: config.version,
    request,
    remote: config.origin,
    review: r,
    seconds: Math.floor(Date.now() / 1000),
    epoch: grants.epoch(),
    sequence: [],
    expected: null,
  };
  const clean = () =>
    check(!work.length, "Commit your current changes before switching, pulling or pushing.");
  switch (request.kind) {
    case "commit": {
      check(work.length, "There are no changes to commit.");
      const hidden = new Set(before.filter((f) => !selected(f)).map((f) => f.path));
      check(!work.some((w) => hidden.has(w.row.path)), "This commit would replace an excluded Git object.");
      r.message = request.message;
      r.author = request.author;
      r.email = request.email;
      r.commits = 1;
      break;
    }
    case "branch": {
      unique(config, request.name);
      r.branch = request.name;
      r.target = head;
      r.message = "Create and select this local branch. Keep the current files and edits.";
      work = [];
      break;
    }
    case "switch": {
      clean();
      const target = config.refs.find((f) => f.name === request.name);
      check(target && request.name !== branch.name, "Select another local branch.");
      files = db.snapshot(target.head);
      r.branch = target.name;
      r.target = target.head;
      r.message = "Switch the shared Working Tree to this local branch.";
      work = incoming(files, local, "checkout").filter(
        (w) => w.row.action !== "keep" && w.row.action !== "exclude",
      );
      break;
    }
    case "github":
    case "pull": {
      const first = !config.origin;
      if (request.kind === "pull") {
        clean();
        check(
          config.origin && head && branch.upstream === head,
          "Pull requires a linked branch without unpublished commits.",
        );
      } else if (!first) {
        clean();
        check(!request.keepLocal, "Use Switch for an existing Project.");
      } else {
        check(
          !head || request.keepLocal,
          "Select Keep current files to preserve existing local commits while linking GitHub.",
        );
        check(!request.keepLocal || local.size > 0, "Import files into an empty Project first.");
      }
      const name = request.kind === "github" ? request.repository : config.origin!.repository;
      const { github, remote, defaultBranch } = await grants.connect(name, config.origin);
      const targetBranch = request.kind === "github" ? (request.branch ?? defaultBranch) : branch.name;
      if (request.kind === "github") {
        if (first) {
          const old = config.refs.find((r) => r.name === targetBranch);
          if (old?.head) {
            op.savedBranch = "local-" + old.head.slice(0, 10);
            unique(config, op.savedBranch);
          }
          if (!old) unique(config, targetBranch);
        } else unique(config, targetBranch);
      }
      const target = await github.ref(targetBranch);
      check(target, "GitHub branch not found.");
      if (request.kind === "pull") {
        check(head !== target, "The branch is up to date.");
        check(
          head && (await github.descendant(head, target)),
          "The remote diverged. Local files were preserved.",
        );
      }
      const source = await github.source(target);
      const prior = new Map(before.map((f) => [f.path, f]));
      for (const file of source.files) {
        const old = prior.get(file.path);
        if (!first && old?.id && selected(file) && old.oid === file.oid && old.size === file.size)
          file.id = old.id;
      }
      op.remote = remote;
      op.tree = source.tree;
      op.expected = target;
      r.repository = name;
      r.target = target;
      r.branch = targetBranch;
      files = source.files;
      const link = request.kind === "github" && request.keepLocal;
      r.message = link
        ? "Link this commit as the baseline. Keep all current files. Missing Git files will appear as local deletions."
        : first
          ? "Import the selected files. Other Project files stay in place."
          : request.kind === "pull"
            ? "Fast-forward from GitHub and apply the listed changes."
            : "Check out a new local branch from GitHub.";
      if (op.savedBranch)
        r.message += " Retain the previous " + targetBranch + " history on " + op.savedBranch + ".";
      work = incoming(files, local, link ? "link" : first ? "overlay" : "checkout");
      if (!first) work = work.filter((w) => w.row.action !== "keep" && w.row.action !== "exclude");
      break;
    }
    case "push": {
      clean();
      check(head && config.origin, "Link a GitHub repository before pushing.");
      const { github } = await grants.connect(config.origin.repository, config.origin, true);
      const current = await github.ref(branch.name);
      check(current !== head, "This branch is already published.");
      check(current === branch.upstream, "The remote branch changed. Review it before publishing.");
      op.expected = current;
      op.sequence = sequence(db, branch);
      r.commits = op.sequence.length;
      r.current = current;
      r.target = head;
      // Include every change that will leave Weave, even a file added in
      // one pending commit and deleted before the tip.
      work = [];
      for (const id of op.sequence) {
        const commit = db.commit(id);
        const items = changedGitFiles(db.snapshot(commit.parent), db.snapshot(id));
        for (const w of items) {
          check(w.row.size <= 100 * 1024 * 1024, "A commit includes a file larger than GitHub supports.");
          work.push({ ...w, row: { ...w.row, commit: id } });
        }
      }
      r.message = current
        ? "Publish these commits to the existing GitHub branch."
        : "Create this GitHub branch at the reviewed commit.";
      break;
    }
  }
  check(work.length <= 300000, "Too many Git changes to review together.");
  counts(r, work);
  check(
    grants.epoch() === op.epoch && db.config().version === op.version,
    "Project access changed. Review again.",
  );
  r.approval = sha(JSON.stringify([project, randomUUID(), op]));
  db.atomic(() => db.register(op, work, files));
  return review(db, r.approval, 0);
}
