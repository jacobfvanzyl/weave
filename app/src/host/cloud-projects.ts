import type {
  CloudProject,
  DirectoryReply,
  DirectoryRequest,
  GitAction,
  GitResult,
} from '../../../protocol/thread/v2';
import { WorkingTreeFiles } from './working-tree';

export type { CloudProject };
export type Projects = {
  items: CloudProject[];
  byId: Map<string, CloudProject>;
  threads: Map<string, CloudProject>;
};

const valid = (project: CloudProject) =>
  !!project &&
  /^p-[0-9a-f]{20}$/.test(project.id) &&
  typeof project.name === 'string' &&
  !!project.name.trim() &&
  project.name.length <= 80 &&
  !/[\p{Cc}\p{Cf}]/u.test(project.name) &&
  Number.isSafeInteger(project.createdAt);

type Send = (input: DirectoryRequest) => Promise<DirectoryReply>;

// One paired directory owns the inventory and the bindings. A file view
// closes over its original Project ID for its entire lifetime.
export class ProjectDirectory {
  #value?: Projects;
  #version = 0;
  #loading?: Promise<void>;
  #views = new Map<string, WorkingTreeFiles>();
  constructor(
    private readonly request: Send,
    private readonly notify: () => void,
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
  async git(project: string, action: GitAction): Promise<GitResult> {
    if (!this.#value?.byId.has(project)) throw Error('Reopen the original Project.');
    const reply = await this.request({ kind: 'projectGit', project, action });
    if (reply.kind !== 'projectGit' || reply.project !== project)
      throw Error('Git returned a different Project.');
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
  async create(key: string, name: string) {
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
      throw Error('Refresh Projects before opening this Thread.');
    this.reset();
    this.#value = { ...previous, threads: new Map(previous.threads).set(id, project) };
    this.notify();
  }
  files(project: string) {
    let files = this.#views.get(project);
    if (!files) {
      files = new WorkingTreeFiles(async (request) => {
        if (request.kind !== 'tree') throw Error('Invalid file request.');
        return this.request({ kind: 'projectTree', project, action: request.action });
      });
      this.#views.set(project, files);
    }
    return files;
  }
}
