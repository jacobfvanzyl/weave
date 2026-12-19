import { Fly, personal, type Scope } from "./fly.ts";
import { projectId } from "./projects.ts";
import { checked } from "../processes/contract.ts";
import type { AgentRequest } from "../native/processes.ts";
import type { ProcessAction, ComputeAction, ComputeResult } from "../../protocol/thread/v2.ts";
import { ComputeGrants } from "../processes/grants/index.ts";
import { clientPrefix } from "../processes/index.ts";
import { ownerAction } from "../processes/grants/ledger.ts";
import type { FileIdentity } from "../mcp/files.ts";
import type { Computers } from "./machines.ts";
import { database } from "./database.ts";

// A single Fly grant and scheduler cover all Projects. Each tree keeps a
// separate disk root. Release an idle manager before changing stores.
export class ProjectCompute {
  private fly: Fly;
  private storage: DurableObjectStorage;
  private grants: ComputeGrants;
  private open: (scope: Scope) => Fly;
  private calls = 0;
  private changing = false;

  private machines?: Computers;
  constructor(
    storage: DurableObjectStorage,
    open: (scope: Scope, grants: ComputeGrants) => Fly,
    machines?: Computers,
  ) {
    this.machines = machines;
    this.storage = storage;
    this.grants = new ComputeGrants(database(storage), Date.now, (tree) => this.stored(tree).name);
    this.open = (scope) => open(scope, this.grants);
    storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS fly_scopes (id TEXT PRIMARY KEY, name TEXT NOT NULL, selected INTEGER NOT NULL)",
    );
    const [record] = storage.sql
      .exec<{ id: string; name: string }>("SELECT id,name FROM fly_scopes WHERE selected=1")
      .toArray();
    this.fly = this.open(record ?? personal);
  }

  private stored(id: string) {
    if (id === personal.id) return personal;
    return this.storage.sql
      .exec<{ id: string; name: string }>("SELECT id,name FROM fly_scopes WHERE id=?", projectId.parse(id))
      .one();
  }

  private async run<T>(scope: Scope | undefined, work: (fly: Fly) => Promise<T>) {
    if (this.changing) throw Error("Computer changing");
    if (scope && scope.id !== this.fly.scope.id) {
      if (this.calls) throw Error("Computer busy");
      this.changing = true;
      try {
        const rebind = await this.fly.releaseScope(scope);
        this.storage.transactionSync(() => {
          rebind?.();
          this.storage.sql.exec("UPDATE fly_scopes SET selected=0 WHERE selected=1");
          this.storage.sql.exec(
            "INSERT INTO fly_scopes VALUES(?,?,1) ON CONFLICT(id) DO UPDATE SET selected=1",
            scope.id,
            scope.name,
          );
        });
        this.fly = this.open(scope);
      } catch (error) {
        // If idle handover closed a manager but its transaction rolled back,
        // rebuild from the still-selected durable route.
        if (!this.calls && this.fly.released) this.fly = this.open(this.fly.scope);
        throw error;
      } finally {
        this.changing = false;
      }
    }
    this.calls++;
    try {
      return await work(this.fly);
    } finally {
      this.calls--;
    }
  }

  // The grant ledger remains available even while a Computer is offline,
  // handing over a Project, or waiting for a publication to finish.
  async manage(raw: ComputeAction, scope?: Scope, verifier?: string): Promise<ComputeResult> {
    const action = ownerAction.parse(raw);
    if (
      action.kind === "computers" ||
      action.kind === "register" ||
      action.kind === "unregister" ||
      action.kind === "reconnect"
    ) {
      if (!this.machines) throw Error("Registration unavailable");
      if (action.kind === "register") await this.machines.register(action.registration);
      if (action.kind === "unregister") this.machines.disconnect(action.id, action.publicKey);
      if (action.kind === "reconnect") this.machines.disconnect(action.id);
      return { kind: "computers", computers: this.machines.list() };
    }
    // A browser request may only be bound by the paired Dispatcher.
    if (action.kind === "connect" || action.kind === "lookup") throw Error("Unknown pending connection");
    if (action.kind === "link") {
      if (!verifier || scope) throw Error("Unknown pending connection");
      return this.grants.link(action, verifier);
    }
    if (action.kind === "approvals") return this.grants.approvals(action);
    if (action.kind !== "decide") return this.grants.manage(action, scope && { ...scope, tree: scope.id });
    const g = this.grants.decide(action);
    if (g) await this.run({ id: g.project, name: g.projectName }, (fly) => fly.approve(g.id, action));
    return { kind: "decision", id: action.id, allow: action.allow };
  }

  access(verifier: string, redeemFor?: string) {
    return this.grants.authenticate(verifier, redeemFor);
  }

  // Deliberately outside run(). File access cannot switch the active
  // Project, take a lease or trigger the Computer's recovery path.
  fileScope(who: FileIdentity, status: boolean) {
    const grant = this.grants.active(who.id);
    if (
      grant.version !== who.version ||
      (grant.personal ? !who.projectName : grant.tree !== who.tree || grant.project !== who.tree)
    )
      throw Error("Permission changed");
    const g = grant.personal
      ? { ...grant, tree: who.tree, project: who.tree, projectName: who.projectName! }
      : grant;
    return { grant: g, publications: status ? this.grants.publications(g) : undefined };
  }

  async external(verifier: string, raw: unknown, selected?: Scope) {
    const g = this.grants.authenticate(verifier);
    const { action, constraints } = this.grants.validate(g.id, raw);
    let scope: Scope;
    if (!g.personal) {
      if (selected) throw Error("Fixed Project");
      scope = { id: g.project, name: g.projectName };
    } else if ("id" in action) {
      // The validated Process owns its target. No mutable connection default,
      // including when another session has switched the active checkout.
      if (selected) throw Error("Fixed Process");
      scope = this.stored(this.grants.jobs.read(action.id, action.kind === "start").info.tree);
    } else {
      if (!selected) throw Error("Choose a Project");
      scope = selected;
      if (action.kind === "plan") {
        const prior = this.grants.jobs.prior(clientPrefix + g.id, action.key);
        if (prior && prior.info.tree !== scope.id) throw Error("Conflicting Project");
      }
    }
    const result = await this.run(scope, (fly) =>
      fly.external(g.id, constraints ? { ...action, requirements: constraints } : action),
    );
    if (this.grants.active(g.id).version !== g.version) throw Error("Permission changed");
    return result;
  }

  owner(method: string, data: unknown) {
    return this.run(undefined, (fly) => fly.owner(method, data));
  }
  alarm() {
    return this.run(undefined, (fly) => fly.alarm());
  }
  async person(raw: ProcessAction, project?: Scope) {
    const action = checked(raw);
    let scope: Scope | undefined;
    if (action.kind === "resources" || action.kind === "plan") {
      scope = project ?? personal;
    } else if (action.kind === "start") {
      const id = await this.run(undefined, (fly) => fly.plannedTree(action.id));
      if (!id || (project && project.id !== id)) throw Error("Unknown Process");
      scope = this.stored(id);
    }
    return this.run(scope, (fly) => fly.person(action));
  }
  agent(id: string, request: AgentRequest, project?: Scope) {
    return this.run(project ?? personal, (fly) => fly.agent(id, request));
  }
}
