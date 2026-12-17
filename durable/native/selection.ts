// Provider grants are complete combinations. Never assemble a new grant
// by taking a tree from one offer and a Computer from another.
import type { ResourceChoices, ResourceOption } from "../../protocol/thread/v2.ts";
import type { PolicyState, Selection, Services } from "./types.ts";
import { canonical, fingerprint } from "../canonical.ts";
import { relativePath } from "./file-policy.ts";

export function filesOnly(id: string, tree: string, label: string, directory = ""): ResourceOption {
  return { id, tree, label, directory, environment: null, version: null, profile: null, computer: null };
}

export function execution(
  files: ResourceOption,
  environment: { id: string; version: string },
  profile: string,
  computers: string[],
): ResourceOption[] {
  const base = { ...files, environment: environment.id, version: environment.version, profile };
  const prefix = files.id + "/" + environment.id + "/" + profile + "/";
  return [
    { ...base, id: prefix + "auto" },
    ...computers.map((computer) => ({ ...base, id: prefix + "on-" + computer, computer })),
  ];
}

export function selection(o: ResourceOption): Selection {
  return {
    tree: o.tree,
    directory: o.directory,
    environment: o.environment,
    compute: o.profile,
    ...(o.version ? { environmentVersion: o.version } : {}),
    ...(o.computer ? { computer: o.computer } : {}),
  };
}

// Copy only public labels and IDs. All mutable availability, cost and
// preparation checks still belong to the exact launch proposal.
function choices(offers: readonly ResourceOption[]) {
  const ids = new Set(["inherit"]);
  const result: ResourceOption[] = [];
  const text = (s: string) => typeof s === "string" && !!s.trim() && !/[\u0000-\u001f\u007f]/.test(s);
  for (const { id, tree, label, directory, environment, version, profile, computer } of offers) {
    if (
      ids.has(id) ||
      ![id, tree, label].every(text) ||
      !relativePath(directory) ||
      (profile === null
        ? environment !== null || version !== null || computer !== null
        : !text(profile) ||
          !environment ||
          !text(environment) ||
          !version ||
          !text(version) ||
          (computer !== null && !text(computer)))
    )
      throw Error("Invalid resource options");
    ids.add(id);
    result.push({ id, tree, label, directory, environment, version, profile, computer });
  }
  if (new TextEncoder().encode(JSON.stringify(result)).length > 96 * 1024)
    throw Error("Resource inventory too large");
  return result;
}

function match(options: ResourceOption[], current?: Selection | null) {
  return (
    options.find(
      (o) =>
        o.tree === current?.tree &&
        o.directory === (current.directory ?? "") &&
        o.profile === (current.compute ?? null) &&
        (!o.profile || o.environment === current.environment) &&
        (!current.environmentVersion || o.version === current.environmentVersion) &&
        o.computer === (current.computer ?? null),
    )?.id ?? null
  );
}

export function processChoices(
  offers: readonly ResourceOption[],
  defaults?: Selection,
): Promise<ResourceChoices> {
  const options = choices(offers).filter((o) => o.profile !== null);
  const selected = match(options, defaults);
  return fingerprint([options, selected]).then((revision) => ({
    revision,
    options,
    selected,
    inherited: selected,
    source: "default",
  }));
}

function inherited(s: PolicyState, services: Services): Selection | null {
  return s.home ? services.session(s.home) : { tree: s.tree, ...services.defaults };
}

function eligible(s: PolicyState, services: Services) {
  const d = s.template?.definition;
  return choices(services.resources?.() ?? []).filter(
    (o) =>
      !o.profile ||
      ((!d?.compute || d.compute === o.profile) && (!d?.environment || d.environment === o.environment)),
  );
}

// Recheck the exact offer on every new operation. A withdrawn or replaced
// pin cannot silently become the personal default. Already proposed work
// retains its own separate original grant and receipt.
export function effective(s: PolicyState, services: Services): Selection | null {
  if (!s.selected) return inherited(s, services);
  try {
    const selected = s.selected;
    if (eligible(s, services).some((o) => canonical(o) === canonical(selected))) return selection(selected);
  } catch {
    /* No usable grant. */
  }
  return null;
}

export async function threadChoices(s: PolicyState, services: Services): Promise<ResourceChoices> {
  if (s.application || s.closed) throw Error("Resources unavailable");
  const options = eligible(s, services);
  const base = inherited(s, services);
  const fallback = match(options, base);
  const current = s.selected;
  const selected = current
    ? (options.find((o) => canonical(o) === canonical(current))?.id ?? null)
    : fallback;
  const source =
    !selected && (current || s.home || base?.tree)
      ? "unavailable"
      : current
        ? "thread"
        : s.home
          ? "session"
          : "default";
  const revision = await fingerprint([
    s.generation,
    s.selectionKey,
    s.home,
    s.template?.id,
    options,
    selected,
    fallback,
    source,
  ]);
  return { revision, source, selected, inherited: fallback, options };
}
