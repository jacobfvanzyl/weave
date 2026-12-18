// This module is only used in isolated workerd tests.
import { CloudDispatcher } from "../dispatcher.ts";
import { CloudThread } from "../authority.ts";
import { connectedFixtures, grant } from "../../native/fixture.ts";
import { capabilities } from "../../native/templates.ts";
export { default } from "../dispatcher.ts";

const resources = { environment: "test", compute: "small" };

export class Dispatcher extends CloudDispatcher {
  protected accepts = capabilities(grant().settings, ["weave_ask", "weave_api"], resources);
}

export class Authority extends CloudThread {
  protected async placement() {
    return { grant: grant(), services: connectedFixtures, resources };
  }
}
