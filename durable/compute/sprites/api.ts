// Sprites transport. Keep deployment credentials, URLs and upstream errors on this side.

import type { Execution } from "../../../protocol/compute/index.ts";
import { systemPath } from "../bootstrap.ts";

export interface Socket {
  readonly readyState: number;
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

type Sprite = {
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
  #connect: Connector;
  #headers: Record<string, string>;
  #organization: string;
  #config: Record<string, number | boolean>;

  constructor(access: Access, profile: Execution["profile"], connect: Connector) {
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
    this.#organization = organization;
    this.#headers = { Authorization: "Bearer " + token, "Sprites-Api-Version": "2026-12-01" };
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
        headers: { ...this.#headers, "Content-Type": "application/json" },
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

  async lookup(machine: Identity) {
    return this.#owned(machine, await this.#request("GET", "/" + machine.name));
  }

  async ready(machine: Identity, start = false) {
    const sprite = await this.lookup(machine);
    if (
      sprite.url_settings?.auth !== "sprite" ||
      Object.entries(this.#config).some(([k, v]) => sprite.config?.[k] !== v)
    )
      throw Error("Computer configuration mismatch");
    if (sprite.status === "running") return;
    if (!start || !["cold", "warm", "suspended"].includes(sprite.status)) throw Error("Computer unavailable");
    // /start streams status lines. Verify the final state independently.
    await this.#request("POST", "/" + machine.name + "/start", { cold: false });
    await this.ready(machine);
  }

  async destroy(machine: Identity) {
    await this.#request("DELETE", "/" + machine.name);
  }

  async signal(machine: Identity, session: string, signal: "TERM" | "KILL") {
    await this.#request("POST", "/" + machine.name + "/exec/" + session + "/kill", { signal });
  }

  connect(
    machine: Identity,
    request:
      | { session: string; offset: number }
      | { bootstrap: true }
      | { program: Execution["program"]; directory: string; environment: string },
  ) {
    const url = new URL(this.#base + "/" + machine.name + "/exec");
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const query = url.searchParams;
    query.set("stdin", "true");
    if ("session" in request) {
      url.pathname += "/" + request.session;
      query.set("output_offset", String(request.offset));
    } else {
      const program = "program" in request ? request.program : null;
      const argv = !program
        ? ["/usr/bin/env", "-i", "/bin/bash", "--noprofile", "--norc", "-s"]
        : program.mode === "terminal"
          ? [program.shell]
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
        );
      }
      query.set("dir", "directory" in request ? request.directory : "/var/tmp");
      query.set("path", argv[0]);
      for (const arg of argv) query.append("cmd", arg);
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
