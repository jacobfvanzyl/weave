// The trusted service supplies Connections and Grants. A caller can never
// choose an account, broker or resource by sending tool arguments.
import { fingerprint } from "../../compute/canonical.ts";

export type Connection = Readonly<{
  id: string;
  version: string;
  broker: string;
  account: string;
}>;

export type Mcp = Readonly<{
  kind: "mcp";
  // Pin both the remote contract and the local, account-neutral presentation.
  tool: string;
  schema: Record<string, unknown>;
  alias: string;
  description: string;
  fixed: Readonly<Record<string, string>>;
}>;
export type Git = Readonly<{
  kind: "git";
  tree: string;
  computer: string;
  repository: string;
  push: boolean;
}>;

export type Grant = Readonly<{
  id: string;
  version: string;
  caller: string;
  connection: string;
  expires?: number;
  permission: Mcp | Git;
}>;

// A live policy check is mandatory, including at the broker. It must check
// both revisions against authoritative state and fail closed on revocation.
export type Current = (grant: Grant, connection: Connection) => boolean;

function frozen<T>(value: T): T {
  if (value && typeof value === "object") {
    Object.freeze(value);
    for (const item of Object.values(value)) frozen(item);
  }
  return value;
}

const identifier = (s: unknown) => typeof s === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.:@/-]{0,255}$/.test(s);

export class Access {
  readonly reference: string;
  readonly connection: Connection;
  readonly grant: Grant;
  readonly #current: Current;

  private constructor(reference: string, connection: Connection, grant: Grant, current: Current) {
    this.reference = reference;
    this.connection = connection;
    this.grant = grant;
    this.#current = current;
    Object.freeze(this);
  }

  // Only an opaque, versioned reference belongs in Pi or a process receipt.
  // Include the complete scope so even changing policy under an unchanged
  // version string cannot repurpose a pending approval.
  static async issue(connection: Connection, grant: Grant, current: Current) {
    const c = frozen(structuredClone(connection));
    const g = frozen(structuredClone(grant));
    if (
      ![c.id, c.version, c.broker, c.account, g.id, g.version, g.caller].every(identifier) ||
      Object.keys(c).some((k) => !["id", "version", "broker", "account"].includes(k)) ||
      c.id !== g.connection ||
      !["mcp", "git"].includes(g.permission.kind) ||
      (g.expires !== undefined && !Number.isSafeInteger(g.expires))
    )
      throw Error("Invalid Connection or Grant");
    const reference = await fingerprint(["weave/grant/1", c, g]);
    return new Access(reference, c, g, current);
  }

  active() {
    try {
      return (
        (this.grant.expires === undefined || this.grant.expires > Date.now()) &&
        this.#current(this.grant, this.connection) === true
      );
    } catch {
      return false;
    }
  }

  toJSON() {
    return this.reference;
  }
}
