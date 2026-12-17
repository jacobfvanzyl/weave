import type { Selection, Services } from "../native/types.ts";
import type { ProcessPort } from "../processes/contract.ts";
import type { Resources, Scope } from "./applications.ts";

// Keep the optional preview storage engine out of the public Node/Worker build.
// The owner installs this module next to the trusted machine helpers.
export type ResourcesModule = {
  open(
    home: string,
    bin: string,
    personal: (caller: string) => boolean,
    initialize: boolean,
  ): Promise<{
    selection: Selection;
    accept: Resources;
    services(scope?: Scope): Services;
    processes: ProcessPort;
    close(): Promise<void>;
  }>;
};
