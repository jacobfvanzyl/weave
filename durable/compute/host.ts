// Private transport to the limited Rust Host. A trusted caller supplies the
// connector (local executable, SSH or docker exec). Only stdin carries requests.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import {
  SpawnRefused,
  type Exit,
  type Output,
  type ProcessHandle,
  type Size,
} from "../../protocol/compute/index.ts";
import { LeasedProvider, type ComputerOptions } from "./leased.ts";
import type { Bootstrap } from "./bootstrap.ts";
import { bindEnvironment } from "./environment.ts";
import { checkSize } from "./placement.ts";
import type { Reservation } from "./receipts.ts";
import { gitRelay } from "./git.ts";
import type { GitAccess } from "../connections/git.ts";

export type Connector = readonly [string, ...string[]];
type Page = {
  start: number;
  output: { stream: Output["stream"]; data: string; end: number }[];
  gap: boolean;
  exit: Exit | null;
};
type Hello = {
  launcher?: boolean;
  processes?: number;
  git?: number;
  environment?: number;
  writerFence?: number;
  version: number;
  os: string;
  arch: string;
  identity: string;
};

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

export class HostProvider extends LeasedProvider {
  readonly #wrapped?: string;
  #link?: Connection;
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
      options.git,
    );
    this.#git = options.git;
    this.#wrapped = definition?.digest;
    if (permanent) this.#connector = [...options.connector];
  }

  protected connector(): Connector {
    if (!this.#connector) throw Error("No Host connector");
    return this.#connector;
  }
  protected async disconnect() {
    this.#relay?.stop();
    this.#link?.close();
    await this.#relay?.done;
  }
  #serveGit(entry: Reservation) {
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
  protected async connect() {
    if (this.closed) throw Error("Provider closed");
    if (this.#link && !this.#link.closed) return this.#link;
    const link = new Connection(this.connector());
    this.#link = link;
    try {
      const hello = await link.call<Hello>("hello");
      const { os, arch } = this.placement.computer.capabilities;
      const identity = this.store.host();
      if (
        hello.version !== 1 ||
        (hello.launcher ?? false) !== !!this.#wrapped ||
        hello.environment !== 1 ||
        hello.processes !== 1 ||
        (this.#git && hello.git !== 1) ||
        ("reserve" in this.replica && hello.writerFence !== 1) ||
        hello.os !== os ||
        hello.arch !== arch ||
        !hello.identity ||
        (identity && identity !== hello.identity)
      )
        throw Error("Different Computer");
      if (!identity) this.store.bindHost(hello.identity);
      return link;
    } catch (error) {
      link.close();
      throw error;
    }
  }

  inspect(id: string) {
    return this.serial(async () => {
      const machine = this.placement.computer;
      if (machine.id !== id || (machine.lifetime === "managed" && !this.store.machine)) return null;
      await this.connect();
      return structuredClone(machine);
    });
  }
  protected async provision() {
    await this.ready();
  }
  protected async ready() {
    await this.connect();
  }
  protected async prepareEnvironment(step: Bootstrap) {
    const link = await this.connect();
    this.authorize();
    await link.call("bootstrap", "", {
      ...step,
      script: this.#wrapped ?? step.script,
      grant: this.#git?.reference,
      shared: this.store.source,
    });
  }
  protected async cleanup() {
    await this.disconnect();
  }
  protected async dispatch(entry: Reservation, current?: () => boolean) {
    const { directory, program } = entry.request;
    const run = entry.run!;
    const link = await this.connect();
    const peer = this.sibling(entry);
    if ("reserve" in this.replica) {
      try {
        if (program.mode === "terminal" && !(this.replica.live && entry.request.shared))
          throw new SpawnRefused("Terminal writer lifetime unavailable");
        run.reservation = peer
          ? { writer: peer.writer, root: peer.root, live: true }
          : await this.replica.reserve(entry.request.revision, entry.request.shared);
      } catch (error) {
        if (error instanceof SpawnRefused) {
          delete entry.run;
          this.store.save(entry);
        }
        throw error;
      }
      // Both the reservation and launch intent must survive losing the
      // following reply. Recovery may observe, never redispatch.
      this.store.save(entry);
    }
    if (run.reservation?.live) {
      if (!("verify" in this.replica) || !this.replica.verify) throw Error("Missing live verification");
      try {
        await this.replica.verify(run.reservation, entry.request.revision);
      } catch {
        if (!peer) await this.replica.refused(run.reservation);
        delete entry.run;
        this.store.save(entry);
        throw new SpawnRefused("Approved live revision unavailable");
      }
    }
    const access = this.#git;
    const git = access && { reference: access.reference, repository: access.repository };
    const result =
      (access && !access.active()) || (current && !current())
        ? { refused: true }
        : await link.call<{ refused: true } | null>("spawn", run.handle.id, {
            start: {
              directory,
              program,
              root: run.reservation?.root,
              environment: this.environmentDirectory,
              shared: entry.request.shared ? this.store.source : undefined,
              deadline: entry.request.limitMs ? run.deadline : undefined,
              git,
            },
          });
    if (result?.refused) {
      if ("reserve" in this.replica && run.reservation && !peer) await this.replica.refused(run.reservation);
      delete entry.run;
      this.store.save(entry);
      throw new SpawnRefused("Working directory unavailable or replica busy");
    }
    run.session = run.handle.id;
    this.store.save(entry);
    this.#serveGit(entry);
  }
  protected async refresh(entry: Reservation) {
    const run = entry.run!;
    const id = run.handle.id;
    const link = await this.connect();
    let cursor = this.store.offset(id);
    const page = await link.call<Page | null>("observe", id, { cursor });
    if (page === null) {
      this.#relay?.stop();
      run.lost = true;
      this.store.save(entry);
      return;
    }
    if (
      typeof page.gap !== "boolean" ||
      !Number.isSafeInteger(page.start) ||
      page.start < cursor ||
      !(
        page.exit === null ||
        page.exit?.kind === "cancelled" ||
        (page.exit?.kind === "exited" && Number.isInteger(page.exit.code))
      )
    )
      throw Error("Invalid exit proof");
    cursor = page.start;
    for (const frame of page.output) {
      const bytes = Buffer.from(frame.data, "base64");
      if (
        cursor + bytes.length !== frame.end ||
        frame.end - page.start > 65536 ||
        !["stdout", "stderr", "terminal"].includes(frame.stream)
      )
        throw Error("Invalid Host output");
      this.store.append(id, frame.stream, bytes, cursor);
      cursor = frame.end;
    }
    run.session = id;
    if (page.exit) {
      this.#relay?.stop();
    } else {
      this.#serveGit(entry);
    }
    run.exit = page.exit;
    run.gap = page.gap;
    this.store.save(entry);
  }
  protected async published(entry: Reservation) {
    const run = entry.run!;
    if ("reserve" in this.replica && run.reservation && !run.reservation.verified) {
      await this.replica.published(run.published!);
      run.reservation.verified = true;
      this.store.save(entry);
    }
    await (await this.connect()).call("finish", entry.run!.handle.id);
  }
  #control<T>(handle: ProcessHandle, action: string, params: object = {}) {
    return this.serial(async () => {
      const run = this.process(handle);
      if (!run.session || run.lost || run.exit) throw Error("Process unavailable");
      return (await this.connect()).call<T>(action, handle.id, params);
    });
  }
  async write(handle: ProcessHandle, bytes: Uint8Array) {
    await this.#control(handle, "write", { data: Buffer.from(bytes).toString("base64") });
  }
  async resize(handle: ProcessHandle, size: Size) {
    checkSize(size);
    await this.#control(handle, "resize", { size });
  }
  async screen(handle: ProcessHandle) {
    return (await this.snapshot(handle)).content;
  }
  async snapshot(handle: ProcessHandle) {
    const result = await this.#control<{ content: string; cursor: number }>(handle, "screen");
    if (typeof result?.content !== "string" || !Number.isSafeInteger(result.cursor) || result.cursor < 0)
      throw Error("Invalid screen receipt");
    // Format and streamed output share the holder's ordering. Catch up to
    // that exact point before giving the client a cursor into the log.
    if (result.cursor > this.store.offset(handle.id)) {
      await this.serial(async () => {
        const entry = this.store.find("id", handle.lease.id);
        if (entry?.run?.handle.id === handle.id && !entry.run.exit) await this.refresh(entry);
      });
    }
    if (result.cursor > this.store.offset(handle.id)) throw Error("Screen ahead of output");
    return result;
  }
  protected async renew(entry: Reservation, deadline: number) {
    await (await this.connect()).call("extend", entry.run!.handle.id, { deadline });
  }
  async cancel(handle: ProcessHandle) {
    if (!this.process(handle).exit) await this.#control(handle, "cancel");
    if (this.#relay?.id === handle.id) this.#relay.stop();
  }
}
