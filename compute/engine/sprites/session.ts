import type { Socket } from "./api.ts";
import { exchange } from "./prepare.ts";
import type { Program, Size } from "../../contract/index.ts";
import { checkSize } from "../placement.ts";
import type { Api } from "./api.ts";
import type { Receipts, Reservation, Run } from "../receipts.ts";

// The exec API puts argv into the WebSocket request target. Leave room for
// the isolation wrapper and Environment under an 8 KiB HTTP request line.
export function largeScript(program: Program) {
  return !!program.command && new URLSearchParams({ cmd: program.command }).toString().length > 4096;
}

// A shell script is one argv element, never a series of lines on stdin.
// Require its NUL delimiter before execution. A truncated frame runs nothing.
const receive = `IFS= read -r -d '' weave_script || exit 125
exec /bin/bash -c "$weave_script"`;

function timer(action: () => void, ms: number) {
  const handle = setTimeout(action, ms);
  handle.unref?.();
  return handle;
}

// A viewer only reads SQLite. This connection belongs to the provider and
// survives the last viewer. Only open() with a directory can start a command.
export class Session {
  #api: Api;
  #store: Receipts;
  #entry: Reservation;
  #run: Run;
  #socket?: Socket;
  #retry?: NodeJS.Timeout;
  #deadline?: NodeJS.Timeout;
  #closed = false;
  #connected = false;
  #delay = 100;
  #invalid = false;

  constructor(api: Api, store: Receipts, entry: Reservation) {
    this.#api = api;
    this.#store = store;
    this.#entry = entry;
    this.#run = entry.run!;
  }

  close() {
    if (this.#closed) return;
    if (!this.#run.exit) {
      this.#run.disconnected ??= Date.now();
      if (this.#invalid) this.#run.lost = true;
      this.#store.save(this.#entry);
    }
    this.#closed = true;
    clearTimeout(this.#retry);
    clearTimeout(this.#deadline);
    this.#socket?.terminate();
  }

  async #signal(signal: "TERM" | "KILL") {
    const machine = this.#store.machine!;
    await this.#api.lookup(machine);
    if (this.#run.exit || this.#closed) return;
    // The exit frame can arrive before the HTTP response to the signal.
    // Record the stop intent first. Only the exit confirms termination.
    if (signal === "TERM" && !this.#run.cancelling) {
      this.#run.cancelling = true;
      this.#store.save(this.#entry);
    }
    if (this.#run.supervised) {
      const reply = await exchange(this.#api, machine, "", AbortSignal.timeout(15000), 16, {
        control: signal,
        task: this.#run.handle.id,
      });
      if (reply.toString() !== "requested\n") throw Error("Unconfirmed stop request");
    } else await this.#api.signal(machine, this.#run.session!, signal);
  }

  async cancel() {
    if (!this.#run.session) throw Error("Unknown process");
    await this.#signal("TERM");
  }

  rearm(until: number) {
    this.#arm(until);
  }

  #arm(until = this.#run.deadline) {
    clearTimeout(this.#deadline);
    const enforce = async () => {
      if (this.#closed || this.#run.exit) return;
      try {
        await this.#signal("KILL");
      } catch {
        /* Retry while there is still a known session. */
      }
      if (!this.#closed && !this.#run.exit) this.#deadline = timer(enforce, 5000);
    };
    this.#deadline = timer(enforce, Math.max(0, until - Date.now()));
  }

  #send(frame: string | Buffer) {
    if (!this.#connected || this.#socket?.readyState !== 1) throw Error("Process disconnected");
    this.#socket.send(frame);
  }

  write(bytes: Uint8Array) {
    const mode = this.#entry.request.program.mode;
    if (mode === "command") throw Error("Input closed");
    this.#send(mode === "terminal" ? Buffer.from(bytes) : Buffer.concat([Buffer.from([0]), bytes]));
  }

  resize(size: Size) {
    if (this.#entry.request.program.mode !== "terminal") throw Error("Not a terminal");
    checkSize(size);
    this.#send(JSON.stringify({ type: "resize", rows: size.rows, cols: size.columns }));
  }

  #exit(code: number) {
    if (!Number.isInteger(code) || code < 0 || code > 255) throw Error("Invalid exit");
    this.#run.exit = this.#run.cancelling ? { kind: "cancelled" } : { kind: "exited", code };
    this.#store.save(this.#entry);
    this.close();
  }

  #frame(data: Buffer, binary: boolean, input?: Buffer) {
    const { program } = this.#entry.request;
    const tty = program.mode === "terminal";
    const run = this.#run;
    const message = binary ? null : JSON.parse(data.toString());
    if (!this.#connected) {
      if (
        message?.type !== "session_info" ||
        message.tty !== tty ||
        typeof message.session_id !== "string" ||
        !/^[a-zA-Z0-9_-]+$/.test(message.session_id) ||
        (run.session && run.session !== message.session_id)
      )
        throw Error("Invalid session");
      run.session = message.session_id;
      delete run.disconnected;
      this.#store.save(this.#entry);
      this.#connected = true;
      this.#delay = 100;
      this.#arm();
      // The session ID is durable before sending the single launch frame.
      // A reconnect can repeat EOF, but can never submit the script again.
      if (input) this.#send(input);
      if (program.mode === "command") this.#send(Buffer.from([4]));
      return;
    }
    const id = run.handle.id;
    if (tty && binary) this.#store.append(id, "terminal", data);
    else if (tty && message?.type === "exit") this.#exit(message.exit_code);
    else if (!tty && binary && (data[0] === 1 || data[0] === 2))
      this.#store.append(id, data[0] === 1 ? "stdout" : "stderr", data.subarray(1));
    else if (!tty && binary && data[0] === 3 && data.length === 2) this.#exit(data[1]);
    else throw Error("Unknown process frame");
  }

  #disconnected() {
    const run = this.#run;
    run.disconnected ??= Date.now();
    if (!run.session || Date.now() - run.disconnected >= 30000 || this.#invalid) {
      run.lost = true;
      this.close();
      return;
    }
    this.#store.save(this.#entry);
    this.#retry = timer(() => void this.open(), this.#delay);
    this.#delay = Math.min(2000, this.#delay * 2);
  }

  async open(launch?: { directory: string; environment: string }) {
    const run = this.#run;
    const machine = this.#store.machine!;
    if (!launch) {
      if (!run.session || (run.disconnected !== undefined && Date.now() - run.disconnected >= 30000)) {
        this.#disconnected();
        return;
      }
      try {
        if (machine.spendCents !== undefined) await this.#api.ready(machine);
        else await this.#api.lookup(machine);
      } catch {
        if (!this.#closed) this.#disconnected();
        return;
      }
    }
    if (this.#closed) return;
    const program = this.#entry.request.program;
    const input =
      launch && program.mode !== "terminal" && largeScript(program)
        ? Buffer.concat([Buffer.from([0]), Buffer.from(program.command), Buffer.from([0])])
        : undefined;
    const request = launch
      ? {
          ...launch,
          ...(run.supervised ? { task: run.handle.id } : {}),
          program: input ? { ...program, command: receive } : program,
        }
      : { session: run.session!, offset: this.#store.offset(run.handle.id) };
    let ws: Socket;
    try {
      ws = this.#api.connect(machine, request);
    } catch {
      this.#disconnected();
      return;
    }
    this.#socket = ws;
    await new Promise<void>((resolve) => {
      let alive = true;
      const heartbeat = setInterval(() => {
        if (!alive || !this.#connected || ws.readyState !== 1) ws.terminate();
        else if (ws.ping) {
          alive = false;
          ws.ping();
        }
      }, 5000);
      ws.on("pong", () => {
        alive = true;
      });
      ws.on("unexpected-response", (_, response) => {
        if (response.statusCode === 404) this.#invalid = true;
        response.destroy();
        ws.terminate();
      });
      ws.on("error", () => ws.terminate());
      ws.on("message", (data: Buffer, binary) => {
        if (this.#closed || this.#invalid) return;
        try {
          this.#frame(data, binary, input);
          resolve();
        } catch {
          this.#invalid = true;
          ws.terminate();
        }
      });
      ws.once("close", () => {
        clearInterval(heartbeat);
        this.#connected = false;
        if (!this.#closed) this.#disconnected();
        resolve();
      });
    });
  }
}
