// This is a conservative name policy for a single path component. It cannot
// detect credentials hidden under other names or in ordinary project data.
import rules from "./paths.json" with { type: "json" };

export function privateName(component: string) {
  const name = component.toLowerCase();
  return (
    rules.names.includes(name) ||
    rules.prefixes.some((p) => name.startsWith(p)) ||
    rules.suffixes.some((p) => name.endsWith(p))
  );
}
export const privatePath = (path: string) => path.split("/").some(privateName);
export const generatedDirectory = (name: string) => rules.generatedDirectories.includes(name.toLowerCase());
