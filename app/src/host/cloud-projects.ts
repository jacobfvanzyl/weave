import type {
  CloudProject,
  HostedTree,
  TreeGroup,
  TreeLibraryAction,
  TreeLibraryResult,
  DirectoryReply,
  DirectoryRequest,
  GitAction,
  GitResult,
} from '../../../protocol/thread/v2';
import { WorkingTreeFiles } from './working-tree';

export type { CloudProject, HostedTree, TreeGroup };
// CloudProject is the version-one wire name for a file target. Newer
// Dispatchers supply its optional grouping separately from its identity.
export type Library = { trees: Map<string, HostedTree>; groups: Map<string, TreeGroup> };
export type Base = { revision: number; revisionId: string };
export type Projects = {
  library?: Library;
  items: CloudProject[];
  byId: Map<string, CloudProject>;
  threads: Map<string, CloudProject>;
};

const threadId = (id: string) => typeof id === 'string' && /^wt-[\w-]{22}$/.test(id);
const named = (project: CloudProject) =>
  !!project &&
  typeof project.name === 'string' &&
  !!project.name.trim() &&
  project.name.length <= 80 &&
  !/[\p{Cc}\p{Cf}]/u.test(project.name) &&
  Number.isSafeInteger(project.createdAt);

const valid = (p: CloudProject) => named(p) && /^p-[0-9a-f]{20}$/.test(p.id);
const versioned = (p: TreeGroup | HostedTree) => named(p) && Number.isSafeInteger(p.version) && p.version > 0;
const validGroup = (p: TreeGroup) => versioned(p) && /^g-[0-9a-f]{20}$/.test(p.id);
const validTree = (t: HostedTree) =>
  versioned(t) &&
  (t.id === 'working' || valid(t)) &&
  (t.project === null || (typeof t.project === 'string' && /^g-[0-9a-f]{20}$/.test(t.project)));
type Mutation = Exclude<TreeLibraryAction, { kind: 'list' | 'thread' | 'head' | 'threadFiles' }>;
function libraryListing(r: TreeLibraryResult): Projects {
  if (
    r?.kind !== 'list' ||
    !Array.isArray(r.projects) ||
    !r.projects.every(validGroup) ||
    !Array.isArray(r.trees) ||
    !r.trees.every(validTree) ||
    !Array.isArray(r.links)
  )
    throw Error('Invalid Working Tree library.');
  const trees = new Map(r.trees.map((t) => [t.id, t]));
  const groups = new Map(r.projects.map((p) => [p.id, p]));
  if (
    trees.size !== r.trees.length ||
    groups.size !== r.projects.length ||
    r.trees.some((t) => t.project && !groups.has(t.project))
  )
    throw Error('Invalid Working Tree organization.');
  const threads = new Map<string, CloudProject>();
  for (const link of r.links) {
    const t = trees.get(link?.tree);
    if (!t || !threadId(link.threadId) || threads.has(link.threadId)) throw Error('Invalid Thread binding.');
    threads.set(link.threadId, t);
  }
  return { library: { trees, groups }, items: r.trees, byId: trees, threads };
}

type Send = (input: DirectoryRequest) => Promise<DirectoryReply>;

// One paired directory owns the inventory and the bindings. A file view
// closes over its original Working Tree ID for its entire lifetime.
export class ProjectDirectory {
  #value?: Projects;
  #version = 0;
  #loading?: Promise<void>;
  #views = new Map<string, WorkingTreeFiles>();
  constructor(
    private readonly request: Send,
    private readonly notify: () => void,
    private readonly supportsLibrary: () => boolean = () => false,
  ) {}
  get = () => this.#value;
  reset() {
    ++this.#version;
    this.#loading = undefined;
  }
  refresh() {
    const active = (this.#loading ??= this.#refresh().finally(() => {
      if (this.#loading === active) this.#loading = undefined;
    }));
    return active;
  }
  async #refresh() {
    const version = ++this.#version;
    if (this.supportsLibrary()) {
      const result = await this.#library({ kind: 'list' });
      if (version !== this.#version) return;
      this.#value = libraryListing(result);
      this.notify();
      return;
    }
    const reply = await this.request({ kind: 'projects' });
    if (version !== this.#version) return;
    if (
      reply.kind !== 'projects' ||
      !Array.isArray(reply.projects) ||
      !reply.projects.every(valid) ||
      !Array.isArray(reply.links)
    )
      throw Error('Invalid Project list.');
    const byId = new Map(reply.projects.map((p) => [p.id, p]));
    const threads = new Map<string, CloudProject>();
    if (byId.size !== reply.projects.length) throw Error('Duplicate Project ID.');
    for (const { project, threadId } of reply.links) {
      const p = byId.get(project);
      if (!p || !/^wt-[\w-]{22}$/.test(threadId) || threads.has(threadId))
        throw Error('Invalid Project binding.');
      threads.set(threadId, p);
    }
    this.#value = { items: reply.projects, byId, threads };
    this.notify();
  }
  async #library(action: TreeLibraryAction) {
    if (!this.supportsLibrary()) throw Error('Refresh the library before trying again.');
    const reply = await this.request({ kind: 'library', action });
    if (reply.kind !== 'library' || !reply.result) throw Error('Invalid library receipt.');
    return reply.result;
  }
  async createThread(key: string, tree?: string) {
    const r = await this.#library({ kind: 'thread', key, tree: tree ?? null });
    if (r.kind !== 'thread' || !threadId(r.threadId) || r.tree !== (tree ?? null))
      throw Error('The Thread receipt does not match this Working Tree.');
    return r.threadId;
  }
  async head(tree: string): Promise<Base> {
    const r = await this.#library({ kind: 'head', tree });
    if (
      r.kind !== 'head' ||
      r.tree !== tree ||
      !Number.isSafeInteger(r.revision) ||
      r.revision < 1 ||
      !/^[a-f0-9]{64}$/.test(r.revisionId)
    )
      throw Error('Could not confirm this Working Tree revision.');
    return { revision: r.revision, revisionId: r.revisionId };
  }
  async change(a: Mutation): Promise<string> {
    const r = await this.#library(a);
    let id: string;
    switch (a.kind) {
      case 'removeProject':
        if (r.kind !== 'removed' || r.project !== a.project)
          throw Error('Could not confirm Project removal.');
        id = r.project;
        break;
      case 'createProject':
      case 'renameProject':
        if (
          r.kind !== 'project' ||
          !validGroup(r.project) ||
          r.project.name !== a.name ||
          (a.kind === 'renameProject' && (r.project.id !== a.project || r.project.version !== a.expected + 1))
        )
          throw Error('Could not confirm the Project name.');
        id = r.project.id;
        break;
      default:
        if (
          r.kind !== 'tree' ||
          !validTree(r.tree) ||
          ('name' in a && r.tree.name !== a.name) ||
          ('tree' in a && (r.tree.id !== a.tree || r.tree.version !== a.expected + 1)) ||
          (a.kind === 'forkTree' && a.source === r.tree.id) ||
          (a.kind !== 'renameTree' && (a.project ?? null) !== r.tree.project)
        )
          throw Error('Could not confirm the Working Tree change.');
        id = r.tree.id;
    }
    // The receipt may have been retried after another device made changes.
    // Only replace the inventory with a new authoritative listing.
    this.reset();
    await this.refresh();
    return id;
  }
  async git(project: string, action: GitAction): Promise<GitResult> {
    if (!this.#value?.byId.has(project)) throw Error('Reopen the original Working Tree.');
    const reply = await this.request({ kind: 'projectGit', project, action });
    if (reply.kind !== 'projectGit' || reply.project !== project)
      throw Error('Git returned a different Working Tree.');
    const result = reply.result;
    if (result.kind === 'refused') throw Error(result.reason);
    if (
      'approval' in action &&
      ('approval' in result
        ? result.approval
        : result.kind === 'review'
          ? result.review.approval
          : undefined) !== action.approval
    )
      throw Error('Git approval could not be verified. Open the original review.');
    return result;
  }
  async create(key: string, name: string, project?: string) {
    if (this.supportsLibrary()) {
      const id = await this.change({ kind: 'createTree', key, name, project: project ?? null });
      const result = this.#value?.library?.trees.get(id);
      if (!result) throw Error('Refresh the library to open the new Working Tree.');
      return result;
    }
    if (project || this.#value?.library) throw Error('Refresh the library before trying again.');
    const reply = await this.request({ kind: 'createProject', key, name });
    if (reply.kind !== 'project' || reply.key !== key || !valid(reply.project) || reply.project.name !== name)
      throw Error('Invalid Project receipt.');
    const p = reply.project;
    this.reset();
    const byId = new Map(this.#value?.byId).set(p.id, p);
    this.#value = { items: [...byId.values()], byId, threads: this.#value?.threads ?? new Map() };
    this.notify();
    return p;
  }
  link(id: string, project: CloudProject) {
    const previous = this.#value;
    if (!previous || (previous.threads.get(id) && previous.threads.get(id)?.id !== project.id))
      throw Error('Refresh Projects & files before opening this Thread.');
    this.reset();
    this.#value = { ...previous, threads: new Map(previous.threads).set(id, project) };
    this.notify();
  }
  files(project: string) {
    let files = this.#views.get(project);
    if (!files) {
      files = new WorkingTreeFiles(async (request) => {
        if (request.kind !== 'tree') throw Error('Invalid file request.');
        return this.request(
          project === 'working' ? request : { kind: 'projectTree', project, action: request.action },
        );
      });
      this.#views.set(project, files);
    }
    return files;
  }
}
