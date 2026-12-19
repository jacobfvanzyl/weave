import { scopedFileNames, computeToolNames } from "../native/tools.ts";
import { capabilities } from "../native/templates.ts";
import { CloudDispatcher } from "./dispatcher.ts";
import { CloudThread, type Placement } from "./authority.ts";
import { brokered } from "./model.ts";

export { ModelGrant } from "./model.ts";
export { default } from "./dispatcher.ts";

const common = ["weave_api", "weave_ask", "weave_wait_until"];
export class Dispatcher extends CloudDispatcher {
  protected accepts = capabilities(brokered(this.env).settings, common, {});
  protected override acceptsPersonal = capabilities(
    brokered(this.env).settings,
    [
      ...common,
      ...(this.hasTree() ? scopedFileNames : []),
      ...(this.hasProcesses() ? [...computeToolNames, "weave_shell", "weave_terminal"] : []),
    ],
    {},
  );
}

export class Authority extends CloudThread {
  protected async placement(_id: string, _child: boolean): Promise<Placement> {
    return {
      grant: brokered(this.env),
      services: () => ({
        session: () => null,
        files: {
          resolve: () => null,
          authorized: () => false,
          describe: () => "No Working Tree",
          start: () => null,
        },
      }),
    };
  }
}
