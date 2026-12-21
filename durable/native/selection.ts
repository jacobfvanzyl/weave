import type { ResourceChoices } from "../../protocol/thread/v2.ts";
import { canonical, fingerprint } from "../../compute/canonical.ts";
import { choices, match, selection } from "../../compute/engine/resources.ts";
import type { PolicyState, Selection, Services } from "./types.ts";

export { filesOnly, execution, selection, processChoices } from "../../compute/engine/resources.ts";

function inherited(s: PolicyState, services: Services): Selection | null {
  return s.home ? services.session(s.home) : { tree: s.tree, ...services.defaults };
}

export function eligible(s: PolicyState, services: Services, focus?: string | null) {
  const d = s.template?.definition;
  return choices(services.resources?.(s.selected?.tree, focus) ?? []).filter(
    (o) =>
      !o.profile ||
      ((!d?.compute || d.compute === o.profile) && (!d?.environment || d.environment === o.environment)),
  );
}

// Only public labels can change on rename. Keep every authority field,
// including the immutable tree and provider identities, in the comparison.
function sameOffer(a: ResourceChoices["options"][number], b: ResourceChoices["options"][number]) {
  return canonical({ ...a, label: "" }) === canonical({ ...b, label: "" });
}

// Recheck the exact offer on every new operation. A withdrawn or replaced
// pin cannot silently become the personal default. Already proposed work
// retains its own separate original grant and receipt.
export function effective(s: PolicyState, services: Services): Selection | null {
  if (!s.selected) return inherited(s, services);
  try {
    const selected = s.selected;
    if (eligible(s, services).some((o) => sameOffer(o, selected))) return selection(selected);
  } catch {
    /* No usable grant. */
  }
  return null;
}

export async function threadChoices(
  s: PolicyState,
  services: Services,
  focus?: string | null,
): Promise<ResourceChoices> {
  if (s.application || s.closed) throw Error("Resources unavailable");
  const options = eligible(s, services, focus);
  if (focus != null && !options.some((o) => o.tree === focus)) throw Error("Tree unavailable");
  const base = inherited(s, services);
  const fallback = match(options, base);
  const current = s.selected;
  const selected = current ? (options.find((o) => sameOffer(o, current))?.id ?? null) : fallback;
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
