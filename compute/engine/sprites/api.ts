// Sprites transport. Keep deployment credentials, URLs and upstream errors on this side.

import { verifier } from "./directory.ts";
import type { Execution } from "../../contract/index.ts";
import { systemPath } from "../bootstrap.ts";
import { bootstrapReplica } from "./stream.ts";
import { type AssignedMachine, matches, isolated, controlTask, unsampled, version } from "./assigned.ts";

export interface Socket {
  readonly readyState: number;
  readonly bufferedAmount?: number;
  pause?(): void;
  resume?(): void;
  send(body: Buffer | string): void;
  terminate(): void;
  ping?(): void;
  on(kind: "message", listen: (body: Buffer, binary: boolean) => void): void;
  on(
    kind: "unexpected-response",
    listen: (request: unknown, response: { statusCode?: number; destroy(): void }) => void,
  ): void;
  on(kind: "error" | "pong", listen: () => void): void;
  once(kind: "error" | "close", listen: () => void): void;
}
export type Connector = (
  url: string,
  options: {
    headers: Record<string, string>;
    followRedirects: false;
    handshakeTimeout: number;
    maxPayload: number;
  },
) => Socket;

export type Access = {
  endpoint: { loopbackPort: number } | "https://api.sprites.dev";
  organization: string;
  token: string;
};

import type { Identity } from "../receipts.ts";

export type Spend = { cents: number; token: string };

type Sprite = {
  backend?: string;
  secret_env_names?: string[];
  last_running_at?: number | null;
  stop_reason?: { reason?: string };
  spend_limit?: {
    amount_cents: number;
    month_spend_cents: number | null;
    spend_estimated_at?: string | null;
    reached_at?: string | null;
    reached: boolean;
  } | null;
  name: string;
  organization: string;
  id: string;
  labels: string[];
  config: Record<string, unknown>;
  url_settings: { auth: string };
  status: string;
};

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number) {
    super("Computer request failed");
    this.status = status;
  }
}

export class Api {
  #base: string;
  #assigned?: AssignedMachine;
  #spend?: Spend;
  #connect: Connector;
  #headers: Record<string, string>;
  #organization: string;
  #config: Record<string, number | boolean>;

  constructor(
    access: Access,
    profile: Execution["profile"],
    connect: Connector,
    spend?: Spend,
    assigned?: AssignedMachine,
  ) {
    if (assigned && (spend || typeof access.endpoint !== "string")) throw Error("Invalid assigned Computer");
    this.#assigned = assigned;
    this.#connect = connect;
    const { endpoint, token, organization } = access;
    const cpu = profile.maxCpus ?? 1;
    const ram = (profile.maxMemoryMiB ?? 1024) / 1024;
    if (![cpu, ram].every((n) => Number.isSafeInteger(n) && n > 0))
      throw Error("Unsupported Computer limits");
    this.#config = {
      max_cpus: cpu,
      max_ram_gb: ram,
      max_disk_gb: 10,
      auto_idle: true,
      idle_timeout_ms: 60000,
      ephemeral_disk: false,
    };
    if (!organization || !token) throw Error("Missing Computer credentials");
    // The pilot provisioner is scoped to a loopback fixture. A qualified
    // service would need separate custody of the privileged limit setter.
    if (spend) {
      if (
        typeof endpoint === "string" ||
        !Number.isSafeInteger(spend.cents) ||
        spend.cents < 1 ||
        spend.cents > 100_000_000 ||
        !spend.token ||
        spend.token === token
      )
        throw Error("Invalid Computer allowance");
      this.#spend = { ...spend };
    }
    this.#organization = organization;
    this.#headers = { Authorization: "Bearer " + token, "Sprites-Api-Version": version };
    if (endpoint === "https://api.sprites.dev") this.#base = endpoint;
    else if (
      Number.isInteger(endpoint.loopbackPort) &&
      endpoint.loopbackPort > 0 &&
      endpoint.loopbackPort <= 65535
    )
      this.#base = "http://127.0.0.1:" + endpoint.loopbackPort;
    else throw Error("Invalid Computer endpoint");
    this.#base += "/v1/sprites";
  }

  async #request(method: string, path: string, data?: unknown) {
    try {
      // workerd accepts manual redirects. Fail them below without forwarding authorization.
      const response = await fetch(this.#base + path, {
        method,
        headers: {
          ...this.#headers,
          ...(method === "PUT" ? { Authorization: "Bearer " + this.#spend!.token } : {}),
          "Content-Type": "application/json",
        },
        redirect: "manual",
        body: data === undefined ? undefined : JSON.stringify(data),
        signal: AbortSignal.timeout(30000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new ApiError(response.status);
      }
      return await response.text();
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(0);
    }
  }

  #owned(machine: Identity, body: string): Sprite {
    let sprite: Sprite;
    try {
      sprite = JSON.parse(body);
    } catch {
      throw new ApiError(0);
    }
    if (
      !sprite?.id ||
      typeof sprite.id !== "string" ||
      sprite.organization !== this.#organization ||
      sprite.name !== machine.name ||
      !Array.isArray(sprite.labels) ||
      !sprite.labels.includes(machine.label) ||
      (machine.id && machine.id !== sprite.id)
    )
      throw Error("Computer ownership unverified");
    return sprite;
  }

  async create(machine: Identity) {
    if (this.#assigned) throw Error("Creation unavailable");
    return this.#owned(
      machine,
      await this.#request("POST", "", {
        name: machine.name,
        start: false,
        labels: [machine.label],
        config: this.#config,
        url_settings: { auth: "sprite" },
      }),
    ).id;
  }

  #bound(machine: Identity) {
    if (this.#assigned && !matches(this.#assigned, machine)) throw Error("Wrong assigned Computer");
  }

  async lookup(machine: Identity) {
    this.#bound(machine);
    return this.#owned(machine, await this.#request("GET", "/" + machine.name));
  }

  #configuration(sprite: Sprite) {
    if (
      sprite.url_settings?.auth !== "sprite" ||
      (this.#assigned &&
        (!Array.isArray(sprite.secret_env_names) ||
          sprite.secret_env_names.length !== 0 ||
          sprite.config?.init !== "auto")) ||
      Object.entries(this.#config).some(([k, v]) => sprite.config?.[k] !== v)
    )
      throw Error("Computer configuration mismatch");
  }

  #checkLimit(sprite: Sprite, cents: number) {
    const limit = sprite.spend_limit;
    if (
      sprite.backend !== "sprites_2" ||
      limit?.amount_cents !== cents ||
      (!(this.#assigned && unsampled(limit)) &&
        (limit.month_spend_cents === null ||
          !Number.isSafeInteger(limit.month_spend_cents) ||
          limit.month_spend_cents < 0 ||
          limit.month_spend_cents >= cents)) ||
      limit.reached_at != null ||
      limit.reached !== false ||
      sprite.stop_reason?.reason === "spend_limit"
    )
      throw Error("Computer spend limit unverified");
  }

  async setLimit(machine: Identity, persist: () => void) {
    const spend = this.#spend;
    if (!spend || machine.spendCents !== undefined) return;
    const before = await this.lookup(machine);
    this.#configuration(before);
    // Set only once, on a newly allocated, cold machine. Record intent
    // before PUT. Never raise or silently replace an existing limit.
    if (
      !machine.id ||
      before.backend !== "sprites_2" ||
      before.status !== "cold" ||
      before.spend_limit != null ||
      before.stop_reason?.reason === "spend_limit"
    )
      throw Error("Cannot set Computer spend limit");
    machine.spendCents = spend.cents;
    persist();
    const body = await this.#request("PUT", "/" + machine.name, {
      spend_limit: { amount_cents: spend.cents },
    });
    const after = this.#owned(machine, body);
    if (after.status !== "cold") throw Error("Unexpected Computer start");
    this.#checkLimit(after, spend.cents);
  }

  async assignedCold(machine: Identity) {
    const sprite = await this.lookup(machine);
    if (!this.#assigned || sprite.status !== "cold") throw Error("A stopped Computer is required");
    this.#configuration(sprite);
    this.#checkLimit(sprite, this.#assigned.spendCents);
    return sprite;
  }

  async fresh(machine: Identity) {
    const sprite = await this.assignedCold(machine);
    if (sprite.last_running_at != null) throw Error("A fresh cold Computer is required");
    if (!sprite.spend_limit || (!unsampled(sprite.spend_limit) && sprite.spend_limit.month_spend_cents !== 0))
      throw Error("Computer already used");
  }

  async cold(machine: Identity) {
    if (!this.#assigned) throw Error("No assigned Computer");
    const before = await this.lookup(machine);
    this.#configuration(before);
    if (before.status === "cold") return;
    if (!["running", "warm", "suspended"].includes(before.status)) throw Error("Cannot confirm stop");
    await this.#request("POST", "/" + machine.name + "/stop", { cold: true });
    const stopped = await this.lookup(machine);
    this.#configuration(stopped);
    if (stopped.status !== "cold") throw Error("Stop unconfirmed");
  }

  async ready(machine: Identity, start = false) {
    const sprite = await this.lookup(machine);
    this.#configuration(sprite);
    if (this.#assigned) this.#checkLimit(sprite, this.#assigned.spendCents);
    if (this.#spend) {
      if (machine.spendCents !== this.#spend.cents) throw Error("Computer allowance changed");
      this.#checkLimit(sprite, machine.spendCents);
    }
    if (sprite.status === "running") return;
    if (!start || !["cold", "warm", "suspended"].includes(sprite.status)) throw Error("Computer unavailable");
    // /start streams status lines. Verify the final state independently.
    await this.#request("POST", "/" + machine.name + "/start", { cold: false });
    await this.ready(machine);
  }

  async destroy(machine: Identity) {
    if (this.#assigned?.reusable) throw Error("Permanent assignment cannot be destroyed");
    this.#bound(machine);
    await this.#request("DELETE", "/" + machine.name);
    if (this.#assigned) {
      try {
        await this.lookup(machine);
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) return;
        throw e;
      }
      throw Error("Disposal unconfirmed");
    }
  }

  async signal(machine: Identity, session: string, signal: "TERM" | "KILL") {
    this.#bound(machine);
    await this.#request("POST", "/" + machine.name + "/exec/" + session + "/kill", { signal });
  }

  connect(
    machine: Identity,
    request:
      | { session: string; offset: number }
      | { bootstrap: true }
      | { replica: true }
      | { verifier: string }
      | { control: "verify" | "TERM" | "KILL"; task: string }
      | { program: Execution["program"]; directory: string; environment: string; task?: string },
  ) {
    this.#bound(machine);
    const url = new URL(this.#base + "/" + machine.name + "/exec");
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const query = url.searchParams;
    query.set("stdin", "true");
    if ("session" in request) {
      url.pathname += "/" + request.session;
      query.set("output_offset", String(request.offset));
    } else {
      const program = "program" in request ? request.program : null;
      const replica = "replica" in request;
      if (replica && !this.#assigned?.reusable) throw Error("Private replica unavailable");
      const argv = replica
        ? ["/usr/bin/python3", "-I", "-S", "-u", "-c", bootstrapReplica]
        : !program
          ? ["/usr/bin/env", "-i", "/bin/bash", "--noprofile", "--norc", "-s"]
          : program.mode === "terminal"
            ? program.command !== undefined
              ? [program.shell, "-c", program.command]
              : this.#assigned && program.shell === "/bin/bash"
                ? ["/bin/bash", "--noprofile", "--norc", "-i"]
                : [program.shell]
            : ["/bin/bash", "-c", program.command];
      if ("environment" in request) {
        const home = "/var/tmp/" + request.environment;
        argv.unshift(
          "/usr/bin/env",
          "-i",
          "HOME=" + home,
          "PATH=" + home + "/bin:" + systemPath,
          "XDG_CACHE_HOME=" + home + "/.cache",
          "TERM=xterm-256color",
          // The unprivileged numeric UID has no entry in /etc/passwd. Keep
          // opaque lease paths and the provider hostname out of the prompt.
          ...(this.#assigned ? ["USER=weave", "LOGNAME=weave"] : []),
          ...(this.#assigned && program?.mode === "terminal" ? ["PS1=weave $ "] : []),
        );
      }
      const directory = "directory" in request ? request.directory : "/var/tmp";
      if ("verifier" in request && !this.#assigned?.reusable) throw Error("Private verifier unavailable");
      if ("task" in request && request.task && !this.#assigned?.reusable) throw Error("Unassigned command");
      const command =
        "control" in request
          ? controlTask(request.task, request.control)
          : "verifier" in request
            ? verifier(request.verifier)
            : this.#assigned
              ? isolated(
                  argv,
                  directory,
                  replica ? "replica" : !program,
                  "task" in request ? request.task : undefined,
                )
              : argv;
      query.set("dir", this.#assigned ? "/var/tmp" : directory);
      query.set("path", command[0]);
      for (const arg of command) query.append("cmd", arg);
      if (program?.mode === "terminal") {
        query.set("tty", "true");
        query.set("rows", String(program.size.rows));
        query.set("cols", String(program.size.columns));
      }
    }
    return this.#connect(url.href, {
      headers: this.#headers,
      followRedirects: false,
      handshakeTimeout: 5000,
      maxPayload: 4 * 1024 * 1024,
    });
  }
}
