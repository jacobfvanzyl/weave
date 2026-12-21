// Both deployments use the same placement and native Process service.
// Only the provisioner, access scope and spending authority differ.
import type { ComputerPool } from "../../compute/engine/pool.ts";
import { resolveEnvironment } from "../../compute/engine/environment.ts";
import { NativeProcesses } from "../native/process-controller.ts";
import { execution, filesOnly, selection } from "../../compute/engine/resources.ts";
import type { ComputeGrants } from "../../compute/processes/grants/index.ts";
import type { RegisteredComputer } from "../../protocol/thread/v2.ts";
import { installed, permanentOptions } from "./permanent.ts";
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
    hosts: () => RegisteredComputer[] = () => [],
    permanentHead?: (tree: string) => Pick<Copies, "forLaunch">,
    managedHead?: (tree: string) => Pick<Copies, "forLaunch">,
    name: (id: string) => string = (id) => id,
  ) {
    const managed = (checkout: string) => {
      if (!valid()) return null;
      if (checkout === tree) return { offer, placement, copies };
      if (!managedHead) return null;
      const selected = linux(checkout, name(checkout), computer);
      return { ...selected, copies: managedHead(checkout) };
    };
    const resources = (checkout = tree) => ({
      options: [
        ...(managed(checkout)?.offer.options ?? []),
        ...permanentOptions(checkout, checkout === tree ? label : name(checkout), hosts()),
      ],
      defaults: managed(checkout)?.offer.defaults ?? offer.defaults,
    });
    // An automatic selection may only use the managed grant. A permanent
    // Computer requires its own concrete option and local-account approval.
    function route(id?: string, requested?: string | null) {
      const checkout = requested ?? tree;
      if (!id || id === computer) {
        const view = managed(checkout);
        return view ? { placement: view.placement, grant, cost: runMicros, copies: view.copies } : null;
      }
      const info = hosts().find((h) => !h.revoked && h.registration.id === id);
      if (!info || (!permanentHead && checkout !== tree)) return null;
      return {
        ...installed(checkout, info.registration),
        cost: 0,
        copies: permanentHead?.(checkout) ?? copies,
      };
    }
    return new NativeProcesses({
      pool,
      pollMs: 0,
      resources,
      clients: grants?.hooks(resources),
      async select(_caller, r) {
        const selected = route(r.computer, r.tree);
        if (
          !selected ||
          r.home ||
          r.directory ||
          (r.environment && r.environment !== selected.placement.environment.id) ||
          (r.environmentVersion && r.environmentVersion !== selected.placement.environment.version) ||
          (r.compute && r.compute !== selected.placement.profile.id) ||
          (r.tree && r.compute === null)
        )
          return null;
        const base = await selected.copies.forLaunch();
        if (!base || route(r.computer, r.tree)?.grant !== selected.grant) return null;
        const { environment, profile } = selected.placement;
        return {
          tree: selected.placement.tree,
          directory: "",
          environment: environment.id,
          environmentVersion: environment.version,
          compute: profile.id,
          ...(r.computer ? { computer: r.computer } : {}),
          atRevision: base.revision,
        };
      },
      policy: (_caller, revision) => ({
        resolve(r) {
          const selected = route(r.computer, r.tree);
          if (!selected || revision === undefined) return null;
          const { profile, environment } = selected.placement;
          return {
            tree: selected.placement.tree,
            grant: selected.grant,
            revision,
            profile,
            environment,
            maxCostMicros: selected.cost,
          };
        },
        current(op) {
          const selected = route(op.target.placement?.computer, op.target.tree);
          return (
            !!selected && op.target.grant === selected.grant && op.target.tree === selected.placement.tree
          );
        },
      }),
    });
  }
  return { offer, placement, plan, processes };
}
