// Deterministic test double. No clock, shell, network, filesystem or provider secrets.
import { SpawnRefused } from "../../protocol/compute/index.ts";
import type {
  Computer,
  ComputeProvider,
  Execution,
  Exit,
  Lease,
  Observation,
  Output,
  ProcessHandle,
  ProcessStatus,
  Size,
} from "../../protocol/compute/index.ts";
import { isDeepStrictEqual } from "node:util";

// A single synthetic file stands in for a replica. Only a successful compare-and-set
// advances its revision. Tests can concurrently edit the source through this interface.
export type Snapshot = { revision: number; text: string };
export interface SimulatedTrees {
  read(tree: string): Snapshot;
  publish(tree: string, base: number, text: string): number;
}

type Machine = {
  computer: Computer;
  profile: Execution["profile"];
  environment: Execution["environment"];
  tree: string;
  online: boolean;
  leases: Set<string>;
  writer?: string;
};
type Run = {
  handle: ProcessHandle;
  exit: Exit | null;
  published: number | null;
  output: Output[];
  input: Uint8Array[];
  size?: Size;
  base: Snapshot;
  text: string;
};
type Reservation = {
  execution: Execution;
  lease: Lease;
  machine: Machine;
  state: "acquired" | "prepared" | "attached" | "detached" | "released";
  run?: Run;
};

function checkSize(size: Size) {
  if (![size.rows, size.columns].every((n) => Number.isSafeInteger(n) && n > 0))
    throw Error("Invalid terminal size");
}

export class SimulatedProvider implements ComputeProvider {
  #machines = new Map<string, Machine>();
  #requests = new Map<string, Reservation>();
  #leases = new Map<string, Reservation>();
  #trees: SimulatedTrees;

  constructor(trees: SimulatedTrees) {
    this.#trees = trees;
  }

  // Register a placement option. A managed Computer is first created by acquire.
  register(computer: Computer, selection: Pick<Execution, "tree" | "profile" | "environment">) {
    if (this.#machines.has(computer.id)) throw Error("Computer already registered");
    const { tree, profile, environment } = structuredClone(selection);
    this.#machines.set(computer.id, {
      computer: structuredClone(computer),
      tree,
      profile,
      environment,
      online: computer.lifetime === "permanent",
      leases: new Set(),
    });
  }

  async inspect(id: string) {
    const m = this.#machines.get(id);
    return m?.online ? structuredClone(m.computer) : null;
  }

  async acquire(request: Execution): Promise<Lease> {
    const prior = this.#requests.get(request.key);
    if (prior) {
      if (!isDeepStrictEqual(prior.execution, request)) throw Error("Request key conflict");
      if (prior.state === "released") throw Error("Lease released");
      return { ...prior.lease };
    }
    const { directory, program, profile, computer } = request;
    if (
      !request.key ||
      !request.tree ||
      !profile.trust ||
      !Number.isSafeInteger(request.revision) ||
      request.revision < 0 ||
      directory.startsWith("/") ||
      directory.includes("\\") ||
      directory.includes("\0") ||
      directory.split("/").includes("..")
    )
      throw Error("Invalid execution target");
    if (program.mode === "terminal") checkSize(program.size);
    const m = this.#machines.get(computer);
    if (
      !m ||
      m.tree !== request.tree ||
      !isDeepStrictEqual(m.environment, request.environment) ||
      !isDeepStrictEqual(m.profile, profile)
    )
      throw Error("Incompatible placement");
    const { os, arch, tools } = m.computer.capabilities;
    const need = profile.requires;
    if (
      (need.os && os !== need.os) ||
      (need.arch && arch !== need.arch) ||
      need.tools?.some((tool) => !tools.includes(tool))
    )
      throw Error("Missing capability");

    const lease = { id: "lease-" + (this.#leases.size + 1), computer };
    const entry: Reservation = { execution: structuredClone(request), lease, machine: m, state: "acquired" };
    m.online = true;
    m.leases.add(lease.id);
    this.#leases.set(lease.id, entry);
    this.#requests.set(request.key, entry);
    return { ...lease };
  }

  #reservation(lease: Lease) {
    const r = this.#leases.get(lease.id);
    if (!r || r.lease.computer !== lease.computer) throw Error("Invalid lease");
    return r;
  }

  async prepare(lease: Lease) {
    const r = this.#reservation(lease);
    if (r.state === "prepared") return;
    if (r.state !== "acquired") throw Error("Cannot prepare lease");
    r.state = "prepared";
  }

  #snapshot(r: Reservation) {
    const current = this.#trees.read(r.execution.tree);
    if (current.revision !== r.execution.revision) throw new SpawnRefused("Revision unavailable");
    return { ...current };
  }

  async attach(lease: Lease) {
    const r = this.#reservation(lease);
    if (r.state === "attached") return;
    if (r.state !== "prepared") throw Error("Computer not prepared");
    this.#snapshot(r);
    r.state = "attached";
  }

  async spawn(lease: Lease) {
    const r = this.#reservation(lease);
    if (r.state !== "attached") throw Error("No attachment");
    if (r.run) return structuredClone(r.run.handle);
    // Serialize writers on this replica. Check the approved revision again in
    // the same synchronous step that reserves the writer and records its handle.
    if (r.machine.writer) throw new SpawnRefused("Replica busy");
    const base = this.#snapshot(r);
    const { program } = r.execution;
    const handle = { id: "process-" + lease.id, lease: r.lease };
    r.machine.writer = lease.id;
    r.run = {
      handle,
      base,
      text: base.text,
      exit: null,
      published: null,
      output: [],
      input: [],
      size: program.mode === "terminal" ? program.size : undefined,
    };
    return structuredClone(handle);
  }

  async reconcile(key: string): Promise<ProcessStatus | null> {
    const run = this.#requests.get(key)?.run;
    if (!run) return null;
    const { handle, exit, published } = run;
    return structuredClone({ handle, exit, published });
  }

  #run(handle: ProcessHandle) {
    const r = this.#reservation(handle.lease);
    if (!r.run || r.run.handle.id !== handle.id) throw Error("Unknown process");
    return r.run;
  }

  #live(handle: ProcessHandle) {
    const run = this.#run(handle);
    if (run.exit) throw Error("Process ended");
    return run;
  }

  async observe(handle: ProcessHandle, cursor: number): Promise<Observation> {
    const { output, exit } = this.#run(handle);
    if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > output.length) throw Error("Invalid cursor");
    return structuredClone({ output: output.slice(cursor), next: output.length, exit });
  }

  async write(handle: ProcessHandle, bytes: Uint8Array) {
    this.#live(handle).input.push(new Uint8Array(bytes));
  }

  async resize(handle: ProcessHandle, size: Size) {
    const run = this.#live(handle);
    if (!run.size) throw Error("Not a terminal");
    checkSize(size);
    run.size = { ...size };
  }

  async cancel(handle: ProcessHandle) {
    const run = this.#run(handle);
    run.exit ??= { kind: "cancelled" };
  }

  // Test controls advance a process without interpreting the supplied command.
  inspectRun(handle: ProcessHandle) {
    const { input, size, text } = this.#run(handle);
    return structuredClone({ input, size, text, execution: this.#reservation(handle.lease).execution });
  }

  emit(handle: ProcessHandle, output: Output) {
    const run = this.#live(handle);
    if (Boolean(run.size) !== (output.stream === "terminal")) throw Error("Wrong output stream");
    run.output.push(structuredClone(output));
  }

  edit(handle: ProcessHandle, text: string) {
    this.#live(handle).text = text;
  }

  exit(handle: ProcessHandle, code: number) {
    this.#live(handle).exit = { kind: "exited", code };
  }

  async checkpoint(handle: ProcessHandle) {
    const run = this.#run(handle);
    if (run.published !== null) return run.published;
    const { machine, execution } = this.#reservation(handle.lease);
    if (run.text !== run.base.text) {
      const revision = this.#trees.publish(execution.tree, run.base.revision, run.text);
      run.base = { revision, text: run.text };
    }
    if (run.exit) {
      run.published = run.base.revision;
      delete machine.writer;
    }
    return run.base.revision;
  }

  async detach(lease: Lease) {
    const r = this.#reservation(lease);
    if (r.state === "released" || r.state === "detached") return;
    if (r.run?.published === null) throw Error("Live or unpublished process");
    r.state = "detached";
  }

  async release(lease: Lease) {
    const r = this.#reservation(lease);
    if (r.state === "released") return;
    if (r.state === "attached") throw Error("Detach before release");
    r.state = "released";
    r.machine.leases.delete(lease.id);
    if (!r.machine.leases.size && r.machine.computer.lifetime === "managed") r.machine.online = false;
  }
}
