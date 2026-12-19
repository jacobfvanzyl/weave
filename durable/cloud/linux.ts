// Both deployments use the same placement and native Process service.
// Only the provisioner, access scope and spending authority differ.
import type { ComputerPool } from "../compute/pool.ts";
import { resolveEnvironment } from "../compute/environment.ts";
import { NativeProcesses } from "../native/process-controller.ts";
import { execution, filesOnly, selection } from "../compute/resources.ts";
import type { ComputeGrants } from "../processes/grants/index.ts";
import type { Copies } from "./checkout.ts";

export function linux(tree: string, label: string, computer: string) {
  const plan = resolveEnvironment({
    tree,
    environment: { id: "linux", version: "1", setup: "test -x /bin/bash && test -x /usr/bin/python3" },
  });

  const profile = {
    id: "small",
    trust: "private",
    requires: { os: "linux", tools: ["bash", "python3"] },
    maxCpus: 1,
    maxMemoryMiB: 1024,
  };
  const options = execution(filesOnly("files", tree, label), plan.environment, profile.id, [computer]);
  const offer = { options, defaults: selection(options[0]) };

  const placement = {
    computer: {
      id: computer,
      lifetime: "managed" as const,
      capabilities: { os: "linux", arch: "amd64", tools: ["bash", "python3"] },
    },
    tree,
    environment: plan.environment,
    profile,
  };
  function processes(
    pool: ComputerPool,
    copies: Pick<Copies, "forLaunch">,
    grant: string,
    runMicros: number,
    valid: () => boolean = () => true,
    grants?: ComputeGrants,
  ) {
    const resources = () => (valid() ? offer : { options: [], defaults: offer.defaults });
    return new NativeProcesses({
      pool,
      pollMs: 0,
      resources,
      clients: grants?.hooks(resources),
      async select(_caller, r) {
        if (
          !valid() ||
          r.home ||
          (r.tree && r.tree !== tree) ||
          r.directory ||
          (r.computer && r.computer !== computer) ||
          (r.environment && r.environment !== plan.environment.id) ||
          (r.compute && r.compute !== profile.id) ||
          (r.tree && r.compute === null)
        )
          return null;
        const base = await copies.forLaunch();
        if (!base || !valid()) return null;
        return {
          ...offer.defaults,
          ...(r.computer ? { computer } : {}),
          atRevision: base.revision,
        };
      },
      policy: (_caller, revision) => ({
        resolve: () =>
          revision === undefined
            ? null
            : {
                tree,
                grant,
                revision,
                profile,
                environment: plan.environment,
                maxCostMicros: runMicros,
              },
        current: (op) => valid() && op.target.grant === grant && op.target.tree === tree,
      }),
    });
  }

  return { offer, placement, plan, processes };
}
