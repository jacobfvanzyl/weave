// Private transport to the limited Rust Host. A trusted caller supplies the
// connector (local executable, SSH or docker exec). Only stdin carries requests.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import type { ComputerOptions } from "./leased.ts";
import { MachineProvider } from "./machine.ts";
import { bindEnvironment } from "./environment.ts";
import type { Reservation } from "./receipts.ts";
import { gitRelay } from "./git.ts";
import type { GitAccess } from "../connections/git.ts";

export type Connector = readonly [string, ...string[]];
export class Connection {
  #child: ChildProcessWithoutNullStreams;
  #reply?: (line?: string) => void;
  closed = false;
  #ready: Promise<boolean>;
  constructor([file, ...args]: Connector) {
    const child = (this.#child = spawn(file, args, { stdio: "pipe" }));
    child.stderr.resume();
    const reader = createInterface({ input: child.stdout });
    const end = () => this.close();
    child.on("error", end);
    child.stdin.on("error", end);
    reader.once("close", end);
    this.#ready = new Promise((resolve) => {
      const timer = setTimeout(() => this.close(), 5000);
      this.#reply = (line) => {
        clearTimeout(timer);
        this.#reply = undefined;
        resolve(line === "weave-compute/1");
      };
    });
    reader.on("line", (line) => this.#reply?.(line));
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.#child.stdin.end();
    this.#child.kill();
    this.#reply?.();
  }
  // The provider serializes requests. Never retry a mutation on disconnect.
  async call<T>(action: string, id = "", params: object = {}): Promise<T> {
    if (!(await this.#ready) || this.closed || this.#reply) throw Error("Host connection unavailable");
    const line = JSON.stringify({ action, id, ...params }) + "\n";
    if (Buffer.byteLength(line) > 256 * 1024) throw Error("Host request too large");
    const response = await new Promise<string | undefined>((resolve) => {
      const timer = setTimeout(() => this.close(), action === "bootstrap" ? 130000 : 20000);
      this.#reply = (value) => {
        clearTimeout(timer);
        this.#reply = undefined;
        resolve(value);
      };
      this.#child.stdin.write(line);
    });
    if (!response) throw Error("Host disconnected");
    let result;
    try {
      result = JSON.parse(response);
    } catch {
      this.close();
      throw Error("Invalid Host response");
    }
    if (!result || !("value" in result)) throw Error("Host request refused");
    return result.value;
  }
}

export class HostProvider extends MachineProvider {
  #connector?: Connector;
  readonly #git?: GitAccess;
  #relay?: ReturnType<typeof gitRelay>;
  constructor(
    options: ComputerOptions & { git?: GitAccess } & (
        { connector: Connector; requireLauncher?: boolean } | { managedBinding: string }
      ),
  ) {
    const permanent = "connector" in options;
    if (!permanent && "reserve" in options.replica)
      throw Error("Managed transport has no bound native directory");
    if (permanent !== (options.placement.computer.lifetime === "permanent"))
      throw Error("Computer lifetime mismatch");
    if (
      permanent &&
      (options.placement.profile.maxMemoryMiB !== undefined ||
        options.placement.profile.maxCpus !== undefined)
    )
      throw Error("Permanent Hosts cannot enforce resource limits");
    const wrapped = permanent && options.requireLauncher;
    const definition = wrapped ? bindEnvironment(options.placement, options.plan) : undefined;
    if (definition && (definition.pins.length || definition.scripts.length || options.git))
      throw Error("Wrapped Computer requires an empty Environment");
    super(
      options,
      permanent
        ? JSON.stringify([wrapped ? "wrapped" : "host", ...options.connector])
        : options.managedBinding,
      definition?.digest,
    );
    this.#git = options.git;
    if (permanent) this.#connector = [...options.connector];
  }

  protected connector(): Connector {
    if (!this.#connector) throw Error("No Host connector");
    return this.#connector;
  }
  protected openChannel() {
    return new Connection(this.connector());
  }
  protected override async stopGit(id?: string) {
    if (id && this.#relay?.id !== id) return;
    this.#relay?.stop();
    await this.#relay?.done;
  }
  protected override serveGit(entry: Reservation) {
    const access = this.#git;
    const run = entry.run!;
    const id = run.handle.id;
    if (!access || this.closed || this.#relay?.id === id || run.unconfirmed || !access.active()) return;
    const identity = this.store.host();
    if (typeof identity !== "string") throw Error("No bound Host");
    this.#relay?.stop();
    this.#relay = gitRelay({
      id,
      identity,
      access,
      connector: this.connector(),
      pending: (unconfirmed) => {
        if (unconfirmed) run.unconfirmed = true;
        else delete run.unconfirmed;
        this.store.save(entry);
      },
    });
  }
}
