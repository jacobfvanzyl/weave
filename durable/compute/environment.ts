// The owner resolves this before requesting approval. Only Environment crosses
// the Thread boundary. A Project can supply requirements, never its own trust.
import { createHash } from "node:crypto";
import type { Environment } from "../../protocol/compute/index.ts";

export type Tool = Readonly<{ name: string; sha256: string; installed?: boolean }>;
type Layer = Environment & { tools?: readonly Tool[]; setup?: string };
export type Requirements = {
  tree: string;
  personal?: Layer;
  environment: Layer;
  project?: Layer;
};
export type ProjectTrust = Readonly<{ project: string; tree: string; version: string }>;

function fields(value: object, keys: string[]) {
  if (
    !value ||
    Object.getPrototypeOf(value) !== Object.prototype ||
    Object.keys(value).some((k) => !keys.includes(k))
  )
    throw Error("Invalid Environment fields");
}

function label(value: string) {
  if (typeof value !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,255}$/.test(value))
    throw Error("Invalid Environment identifier");
  return value;
}

function tool(value: Tool): Tool {
  fields(value, ["name", "sha256", "installed"]);
  const { name, sha256, installed = false } = value;
  if (
    typeof name !== "string" ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,79}$/.test(name) ||
    typeof sha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(sha256) ||
    typeof installed !== "boolean"
  )
    throw Error("Invalid executable pin");
  return Object.freeze(installed ? { name, sha256, installed } : { name, sha256 });
}

function layer(value: Layer) {
  fields(value, ["id", "version", "tools", "setup"]);
  const { id, version, tools = [], setup = "" } = value;
  if (
    !Array.isArray(tools) ||
    tools.length > 64 ||
    typeof setup !== "string" ||
    !setup.isWellFormed() ||
    setup.includes("\0")
  )
    throw Error("Invalid Environment requirements");
  const pins = Array.from(tools, tool).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return Object.freeze({ id: label(id), version: label(version), tools: Object.freeze(pins), setup });
}

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

const prefix = "weave-env-v1:";
function compose(input: Requirements) {
  const value = structuredClone(input);
  fields(value, ["tree", "personal", "environment", "project"]);
  const tree = label(value.tree);
  const personal = value.personal === undefined ? null : layer(value.personal);
  const reusable = layer(value.environment);
  const project = value.project === undefined ? null : layer(value.project);
  const pins = new Map<string, Tool>();
  const scripts: string[] = [];
  for (const part of [personal, reusable, project]) {
    if (!part) continue;
    if (part.setup) scripts.push(part.setup);
    for (const pin of part.tools) {
      const prior = pins.get(pin.name);
      if (prior && (prior.sha256 !== pin.sha256 || prior.installed !== pin.installed))
        throw Error("Conflicting executable pins");
      pins.set(pin.name, pin);
    }
  }
  // Leave space for shell quoting, JSON escaping and two sets of checks in
  // the Host's 256 KiB frame, including worst-case six-byte JSON escapes.
  if (pins.size > 64 || scripts.reduce((bytes, script) => bytes + Buffer.byteLength(script), 0) > 32 * 1024)
    throw Error("Environment too large");
  const version = prefix + digest(["weave/environment/1", tree, personal, reusable, project]);
  const environment = Object.freeze({ id: reusable.id, version });
  // This is the entire input to a reusable base. No hooks, mounted paths,
  // credentials, arbitrary image names or even Project metadata.
  const tools = Object.freeze(reusable.tools.filter((t) => !t.installed));
  const base = Object.freeze({ version: digest(["weave/base/1", tools]), tools });
  return {
    tree,
    environment,
    base,
    project,
    pins: Object.freeze([...pins.values()]),
    scripts: Object.freeze(scripts),
  };
}

export function reviewEnvironment(input: Requirements) {
  const { tree, environment, project, base } = compose(input);
  return Object.freeze({ tree, environment, project, base });
}

export type EnvironmentPlan = Readonly<Pick<ReturnType<typeof compose>, "tree" | "environment" | "base">>;
export type Definition = Readonly<{ digest: string; pins: readonly Tool[]; scripts: readonly string[] }>;
// A JSON copy (including a review) is never executable. Reconstruct a plan
// from the owner's inputs and trust record when reopening a provider.
const definitions = new WeakMap<EnvironmentPlan, Definition>();

export function resolveEnvironment(input: Requirements, trust?: ProjectTrust): EnvironmentPlan {
  const { tree, project, environment, base, pins, scripts } = compose(input);
  if (trust !== undefined) fields(trust, ["project", "tree", "version"]);
  if (
    project?.setup &&
    (trust?.project !== project.id || trust.tree !== tree || trust.version !== environment.version)
  )
    throw Error("Project setup requires explicit trust for this Environment version");
  const plan = Object.freeze({ tree, environment, base });
  definitions.set(plan, Object.freeze({ digest: environment.version.slice(prefix.length), pins, scripts }));
  return plan;
}

export function bindEnvironment(target: { tree: string; environment: Environment }, plan: EnvironmentPlan) {
  fields(target.environment, ["id", "version"]);
  const definition = definitions.get(plan);
  if (
    !definition ||
    plan.tree !== target.tree ||
    plan.environment.id !== target.environment.id ||
    plan.environment.version !== target.environment.version
  )
    throw Error("Resolved Environment required for this placement");
  return definition;
}
