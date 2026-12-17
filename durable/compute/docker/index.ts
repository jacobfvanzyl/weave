// Only the trusted Node process talks to Docker. No daemon socket, host mount,
// credentials or container identifier is passed through the shell contract.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { HostProvider, type Connector } from "../host.ts";
import type { ComputerOptions } from "../leased.ts";
import type { Identity } from "../receipts.ts";
import type { GitAccess } from "../../connections/git.ts";

const execute = promisify(execFile);
const owner = "dev.weave.owner";
const binary = "/usr/local/bin/weave-compute-host";
type DockerOptions = ComputerOptions & { context: string; image: string; git?: GitAccess };

export class DockerProvider extends HostProvider {
  #context: string;
  #image: string;
  #cpus: number;
  #memory: number;

  constructor(options: DockerOptions) {
    const {
      image,
      context,
      placement: { profile, computer },
    } = options;
    const cpus = profile.maxCpus ?? 1,
      memory = profile.maxMemoryMiB ?? 512;
    if (computer.capabilities.os !== "linux" || !context.trim() || !/^sha256:[a-f0-9]{64}$/.test(image))
      throw Error("A Linux Computer, explicit Docker context and local image ID are required");
    if (!Number.isSafeInteger(cpus) || cpus < 1 || !Number.isSafeInteger(memory) || memory < 6)
      throw Error("Invalid container limits");
    super({ ...options, managedBinding: JSON.stringify(["docker", context, image]) });
    this.#context = context;
    this.#image = image;
    this.#cpus = cpus;
    this.#memory = memory;
  }

  async #docker(...args: string[]) {
    try {
      const { stdout } = await execute("docker", ["--context", this.#context, ...args], { timeout: 30000 });
      return stdout.trim();
    } catch {
      throw Error("Docker " + args[0] + " failed");
    }
  }

  protected connector(): Connector {
    const id = this.store.machine?.id;
    if (!id) throw Error("No managed Computer");
    return ["docker", "--context", this.#context, "exec", "-i", id, binary, "connect", "/weave"];
  }

  // Resolve lost create/delete acknowledgements by random ownership label.
  // Pin the immutable ID before starting or deleting. Never act on a name alone.
  async #owned(machine: Identity) {
    const id = await this.#docker(
      "ps",
      "-aq",
      "--no-trunc",
      "--filter",
      "label=" + owner + "=" + machine.label,
    );
    if (!id) return null;
    if (!/^[a-f0-9]{64}$/.test(id) || (machine.id && machine.id !== id))
      throw Error("Container identity mismatch");
    const fields = await this.#docker(
      "container",
      "inspect",
      "--format",
      '{{.Name}} {{.Image}} {{index .Config.Labels "dev.weave.owner"}} {{.State.Status}} {{.HostConfig.NanoCpus}} {{.HostConfig.Memory}} {{.HostConfig.NetworkMode}} {{len .Mounts}}',
      id,
    );
    const [name, image, label, status, cpu, memory, network, mounts] = fields.split(" ");
    if (name !== "/" + machine.name || image !== this.#image || label !== machine.label)
      throw Error("Container ownership unverified");
    return {
      id,
      status,
      valid:
        Number(cpu) === this.#cpus * 1e9 &&
        Number(memory) === this.#memory * 1024 * 1024 &&
        network === "none" &&
        mounts === "0",
    };
  }

  protected async provision() {
    let machine = this.store.machine;
    if (!machine) {
      machine = { name: "weave-" + crypto.randomUUID(), label: crypto.randomUUID() };
      this.store.bind(machine);
      const id = await this.#docker(
        "create",
        "--pull",
        "never",
        "--name",
        machine.name,
        "--label",
        owner + "=" + machine.label,
        "--network",
        "none",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--pids-limit",
        "256",
        "--user",
        "65534:65534",
        "--cpus",
        String(this.#cpus),
        "--memory",
        this.#memory + "m",
        "--memory-swap",
        this.#memory + "m",
        "--no-healthcheck",
        "--init",
        "--entrypoint",
        binary,
        this.#image,
        "serve",
        "/weave",
        "/workspace",
      );
      if (!/^[a-f0-9]{64}$/.test(id)) throw Error("Missing container identity");
      machine = { ...machine, id };
      this.store.bind(machine);
    }
    const found = await this.#owned(machine);
    if (!found?.valid || machine.deleting) throw Error("Container unavailable");
    if (!machine.id) this.store.bind({ ...machine, id: found.id });
    if (found.status === "created") await this.#docker("start", found.id);
    else if (found.status !== "running") throw Error("Container stopped");
    for (let attempt = 0; ; attempt++) {
      try {
        await this.connect();
        return;
      } catch (error) {
        if (attempt >= 4 || this.closed) throw error;
        await delay(100 * (attempt + 1));
      }
    }
  }
  protected async ready() {
    const machine = this.store.machine;
    if (!machine?.id || machine.deleting) throw Error("Container unavailable");
    const found = await this.#owned(machine);
    if (!found?.valid || found.status !== "running") throw Error("Container unavailable");
    await super.ready();
  }

  protected async cleanup() {
    await this.disconnect();
    const machine = this.store.machine;
    if (!machine) return;
    const found = await this.#owned(machine);
    if (found) {
      this.store.bind({ ...machine, id: found.id, deleting: true });
      await this.#docker("rm", "-fv", found.id);
    } else if (machine.id && !machine.deleting) throw Error("Cannot verify container");
    this.store.bind(null);
  }
}
