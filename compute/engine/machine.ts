// The same Host receipts and execution semantics over either the local
// private connector or an authenticated outbound Computer connection.
import { Buffer } from "node:buffer";
import { SpawnRefused, type Exit, type Output, type ProcessHandle, type Size } from "../contract/index.ts";
import { LeasedProvider, type ComputerOptions } from "./leased.ts";
import type { Bootstrap } from "./bootstrap.ts";
import { checkSize } from "./placement.ts";
import type { Reservation } from "./receipts.ts";
import type { GitAccess } from "../contract/git.ts";

export interface Channel {
  readonly closed: boolean;
  close(): void;
  call<T>(action: string, id?: string, params?: object): Promise<T>;
}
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

export abstract class MachineProvider extends LeasedProvider {
  readonly #wrapped?: string;
  #link?: Channel;
  readonly #git?: GitAccess;
  constructor(options: ComputerOptions & { git?: GitAccess }, binding: string, wrapped?: string) {
    super(options, binding, options.git);
    this.#git = options.git;
    this.#wrapped = wrapped;
  }
  protected abstract openChannel(): Channel;
  protected serveGit(_entry: Reservation) {}
  protected async stopGit(_id?: string) {}
  protected async disconnect() {
    this.#link?.close();
    await this.stopGit();
  }
  protected async connect() {
    if (this.closed) throw Error("Provider closed");
    if (this.#link && !this.#link.closed) return this.#link;
    const link = this.openChannel();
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
  // A deployment may supply a verified, machine-local attachment.
  // Use a distinct action so an older connector cannot launch in scratch.
  protected attachment(_entry: Reservation): object | undefined {
    return undefined;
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
    let direct: object | undefined;
    let refused = false;
    try {
      direct = this.attachment(entry);
    } catch {
      // No message was sent. A stale lease or connector with no verifier
      // is a definite refusal, never permission to run in scratch.
      refused = true;
    }
    const result =
      refused || (access && !access.active()) || (current && !current())
        ? { refused: true }
        : await link.call<{ refused: true } | null>(direct ? "spawnDirect" : "spawn", run.handle.id, {
            ...(direct && { direct }),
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
    this.serveGit(entry);
  }
  protected async refresh(entry: Reservation) {
    const run = entry.run!;
    const id = run.handle.id;
    const link = await this.connect();
    let cursor = this.store.offset(id);
    const page = await link.call<Page | null>("observe", id, { cursor });
    if (page === null) {
      await this.stopGit();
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
      await this.stopGit();
    } else {
      this.serveGit(entry);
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
    await this.stopGit(handle.id);
  }
}
