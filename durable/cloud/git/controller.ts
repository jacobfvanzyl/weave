// The Project's Tree object owns these local refs. Publication into the
// Working Tree and publication to GitHub are independent operations.
// Receipts bind a review to this Project, its current branch and a single
// retained Working Tree revision. Ref changes are never agent actions.
import { publish, same, type Store } from "../replica/store.ts";
import { computeFiles, list, withChanges } from "./files.ts";
import { Grants, type GitHub } from "./github.ts";
import { Ledger } from "./ledger.ts";
import {
  GitError,
  actionSchema,
  active,
  check,
  commitId,
  selected,
  treeId,
  type Config,
  type GitFile,
  type Operation,
  type Receipt,
  type Step,
} from "./model.ts";
import { inspect, plan, review, total } from "./plan.ts";
import { bulk, name, stage } from "./receive.ts";
import { pushPage } from "./push.ts";
import type { GitAction, GitResult, GitRevision } from "../../../protocol/thread/v2.ts";

const failure = (reason: string, retryable = false): GitResult => ({ kind: "refused", reason, retryable });
const offline = "Git operation interrupted. Check access and resume the same review.";
const stale = "The Working Tree changed. Refresh Git and review again.";
const accessChanged = "The GitHub grant changed. Review the operation again.";
const online = (op: Operation) => ["push", "github", "pull"].includes(op.request.kind);

export class Git {
  private db: Ledger;
  private store: Store;
  private project: string;
  private grants: Grants;
  private tail: Promise<void> = Promise.resolve();
  constructor(storage: DurableObjectStorage, store: Store, project: string, seal?: string) {
    this.db = new Ledger(storage);
    this.grants = new Grants(this.db, project, seal);
    this.store = store;
    this.project = project;
  }
  owner(method: string, data: unknown) {
    return this.grants.owner(method, data);
  }
  person(raw: GitAction): Promise<GitResult> {
    const task = this.tail
      .then(async () => {
        const result = actionSchema.safeParse(raw);
        if (!result.success) return failure("Check the GitHub name, branch, revision and Git details.");
        return this.handle(result.data);
      })
      .catch((e: unknown) =>
        e instanceof GitError ? failure(e.message, e.retryable) : failure(offline, true),
      );
    this.tail = task.then(() => {});
    return task;
  }
  private async handle(action: GitAction): Promise<GitResult> {
    if (action.kind === "review") return review(this.db, action.approval, action.offset);
    if (action.kind === "apply" || action.kind === "abandon") {
      const completed = this.db.receipt(action.approval);
      if (completed) return completed;
      const op = this.db.proposal(action.approval);
      const config = this.db.config();
      const pending = config.pending;
      check(config.version === op.version, "The branch changed. Review this operation again.");
      check(!pending || pending === action.approval, "Another Git operation is pending. Resume it first.");
      const step: Step = pending ? this.db.get<Step>("step")! : { approval: action.approval, index: 0 };
      check(step?.approval === action.approval);
      // A reply may have been lost between updating the tree and
      // advancing local refs. Check that exact publication first.
      if (step.publishing && step.token) {
        const head = await this.store.proof({
          operation: name(action.approval),
          base: op.review.base,
          token: step.token,
        });
        if (head) return this.finishSelection(config, op, step, head);
      }
      if (step.remoteUpdate) {
        check(op.request.kind === "push" && op.remote);
        const { github } = await this.grants.connect(op.remote.repository, op.remote);
        const tip = await github.ref(op.review.branch);
        if (tip === op.review.target) return this.pushed(config, op);
        if (action.kind === "abandon")
          check(tip === op.expected, "The remote has moved. Inspect it before clearing this push.");
      }
      if (action.kind === "abandon") {
        if (step.publishing)
          check(
            !same(op.review.base, await this.store.current()),
            "This publication is unresolved. Resume it first.",
          );
        this.db.atomic(() => {
          if (pending) {
            this.db.remove("step");
            this.db.put("config", { ...config, pending: null });
          }
          this.db.cleanup(action.approval);
        });
        return { kind: "abandoned", approval: action.approval };
      }
      check(same(op.review.base, await this.store.current()), stale);
      this.valid(op);
      if (!pending) {
        config.pending = action.approval;
        this.db.atomic(() => {
          this.db.put("config", config);
          this.db.checkpoint(step);
        });
      }
      return this.apply(config, op, step);
    }
    const base = await this.store.current();
    if ("revision" in action && action.revision) check(base.revisionId === action.revision, stale);
    if (action.kind === "status" || action.kind === "diff")
      return inspect(this.db, this.store, this.grants, action, base);
    return plan(this.db, this.store, this.grants, this.project, action, base);
  }

  private valid(op: Operation) {
    if (online(op)) check(op.epoch === this.grants.epoch(), accessChanged);
  }

  private done(config: Config, op: Operation, base: GitRevision) {
    const receipt: Receipt = {
      kind: "done",
      approval: op.review.approval,
      intent: op.request.kind,
      branch: config.branch,
      head: active(config).head,
      base,
    };
    this.db.complete(config, receipt);
    return receipt;
  }
  private pushed(config: Config, op: Operation) {
    active(config).upstream = op.review.target;
    return this.db.atomic(() => this.done(config, op, op.review.base));
  }

  private async apply(config: Config, op: Operation, step: Step): Promise<GitResult> {
    const { request, review: r } = op;
    const base = r.base;
    if (request.kind === "branch") {
      config.refs.push({ name: request.name, head: r.current, upstream: null });
      config.branch = request.name;
      return this.db.atomic(() => this.done(config, op, base));
    }
    if (request.kind === "commit") {
      const count = total(r);
      if (step.index < count) {
        const items = this.db.work(r.approval, step.index, 64);
        const result = await computeFiles(this.store, base, items);
        check(result.count);
        this.db.atomic(() => {
          this.db.append("computed-" + r.approval, step.index, result.out);
          step.index += result.count;
          this.db.checkpoint(step);
        });
        if (step.index < count) return this.progress(op, step, "Preparing local commit");
      }
      check(same(base, await this.store.current()), stale);
      const removed = this.db
        .work(r.approval)
        .filter((w) => w.row.action === "delete")
        .map((w) => w.row.path);
      const files = withChanges(
        this.db.snapshot(r.current),
        this.db.read<GitFile>("computed-" + r.approval),
        removed,
      );
      const tree = treeId(files);
      const author = { name: request.author, email: request.email };
      const oid = commitId(tree, r.current, author, op.seconds, request.message);
      config.author = author;
      active(config).head = oid;
      return this.db.atomic(() => {
        this.db.save(
          {
            oid,
            parent: r.current,
            tree,
            local: true,
            base,
            author,
            seconds: op.seconds,
            message: request.message,
          },
          files,
        );
        return this.done(config, op, base);
      });
    }
    let connection: Promise<GitHub> | undefined;
    const connect = async () => {
      check(op.remote);
      this.valid(op);
      const remote = op.remote;
      return (connection ??= this.grants
        .connect(remote.repository, remote, request.kind === "push")
        .then((r) => r.github));
    };
    if (request.kind === "push") {
      const progress = await pushPage(this.db, this.store, op, step, await connect());
      return progress ?? this.pushed(config, op);
    }
    const verify = async () => {
      if (request.kind === "switch") return;
      check(
        (await (await connect()).ref(r.branch)) === op.expected,
        "The remote branch changed. Preview the current commit again.",
      );
      this.valid(op);
    };
    if (!step.cached && request.kind !== "switch") {
      await verify();
      const items = this.db.work(r.approval);
      await bulk(this.db, await connect(), op, items);
      step.cached = true;
      this.db.checkpoint(step);
      if (items.length >= 12) return this.progress(op, step, "Verifying Git files");
    }
    if (step.index < total(r)) {
      await stage(this.db, this.store, op, step, connect);
      if (step.index < total(r)) return this.progress(op, step, "Staging Working Tree");
    }
    await verify();
    check(same(base, await this.store.current()), stale);
    this.valid(op);
    let head = base;
    if (step.token && !(request.kind === "github" && request.keepLocal)) {
      const token = step.token;
      step.publishing = true;
      this.db.checkpoint(step);
      await this.db.storage.sync();
      this.valid(op);
      const outcome = await publish(this.store, { base, operation: name(step.approval), token });
      check(outcome.kind === "published", stale);
      head = outcome.head;
    }
    return this.finishSelection(config, op, step, head);
  }
  private progress(op: Operation, step: Step, phase: string): GitResult {
    return {
      kind: "progress",
      phase,
      approval: step.approval,
      completed: step.index,
      total: total(op.review),
    };
  }
  private async finishSelection(config: Config, op: Operation, step: Step, base: GitRevision) {
    const r = op.review;
    if (op.request.kind === "switch") {
      config.branch = r.branch;
      return this.db.atomic(() => this.done(config, op, base));
    }
    const id = r.target,
      tree = op.tree;
    check(id && tree && op.remote);
    const staged =
      op.request.kind === "github" && op.request.keepLocal && step.token
        ? { operation: name(step.approval), token: step.token }
        : undefined;
    const applied = await list(this.store, { base, ...(staged && { staged }) });
    const files = this.db.read<GitFile>("pending-" + step.approval);
    for (const file of files) {
      if (!selected(file)) continue;
      const actual = applied.get(file.path);
      check(
        actual &&
          actual.size === file.size &&
          actual.executable === (file.mode === "100755") &&
          (!file.id || actual.id === file.id),
      );
      file.id = actual.id;
    }
    check(treeId(files) === tree);
    if (!step.publishing) {
      this.valid(op);
      check(same(base, await this.store.current()), stale);
    }
    if (!config.origin) {
      if (op.savedBranch) {
        const old = config.refs.find((b) => b.name === r.branch);
        check(old?.head);
        old.name = op.savedBranch;
      } else if (config.refs.length === 1 && !config.refs[0].head) config.refs = [];
    }
    config.origin = op.remote;
    config.branch = r.branch;
    config.refs = [
      ...config.refs.filter((ref) => ref.name !== r.branch),
      { name: r.branch, head: id, upstream: id },
    ];
    return this.db.atomic(() => {
      this.db.save({ oid: id, parent: null, tree, local: false, base, ...(staged && { staged }) }, files);
      return this.done(config, op, base);
    });
  }
}
