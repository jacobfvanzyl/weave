// This module is only used in isolated workerd tests.
import { CloudDispatcher } from "../dispatcher.ts";
import { CloudThread } from "../authority.ts";
import { connectedFixtures, grant } from "../../native/fixture.ts";
import { capabilities } from "../../native/templates.ts";
import type { Job } from "../schedules.ts";
export { default } from "../dispatcher.ts";

const resources = { environment: "test", compute: "small" };

export class Dispatcher extends CloudDispatcher {
  protected override projects() {
    return [
      { id: "sample", name: "Pilot sample", kind: "directory", locations: [], createdAt: 1, updatedAt: 1 },
    ];
  }
  protected accepts = capabilities(grant().settings, ["weave_ask", "weave_api"], resources);
}

export class Authority extends CloudThread {
  // A lost acknowledgement, after real admission and before the Dispatcher
  // records it. The marker survives workerd restarts.
  override async trigger(job: Required<Job>) {
    const result = await super.trigger(job);
    if (job.prompt === "ask Lost reply?" && !(await this.ctx.storage.get("lost"))) {
      await this.ctx.storage.put("lost", true);
      throw Error("Dropped test acknowledgement");
    }
    return result;
  }

  protected async placement() {
    return { grant: grant(), services: connectedFixtures, resources };
  }
}
