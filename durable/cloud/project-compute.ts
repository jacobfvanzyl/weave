import { Fly, personal, type Scope } from "./fly.ts";
import { projectId } from "./projects.ts";
import { checked } from "../processes/contract.ts";
import type { AgentRequest } from "../native/processes.ts";
import type { ProcessAction } from "../../protocol/thread/v2.ts";

// A single Fly grant and scheduler cover all Projects. Each tree keeps a
// separate disk root. Release an idle manager before changing stores.
export class ProjectCompute {
  private fly: Fly;
  private storage: DurableObjectStorage;
  private open: (scope: Scope) => Fly;
  private calls = 0;
  private changing = false;

  constructor(storage: DurableObjectStorage, open: (scope: Scope) => Fly) {
    this.storage = storage;
    this.open = open;
    storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS fly_scopes (id TEXT PRIMARY KEY, name TEXT NOT NULL, selected INTEGER NOT NULL)",
    );
    const [record] = storage.sql
      .exec<{ id: string; name: string }>("SELECT id,name FROM fly_scopes WHERE selected=1")
      .toArray();
    this.fly = open(record ?? personal);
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
