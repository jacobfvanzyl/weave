// This is a conservative name policy for a single path component. It cannot
// detect credentials hidden under other names or in ordinary project data.
import rules from "./paths.json" with { type: "json" };

// All rules in paths.json are ASCII. Match PandoFS's canonical decomposition
// and default case fold for comparison with ASCII. After decomposition and
// lowercasing, only sharp s, long s and Latin ligatures need expansion.
// Uppercasing a whole name would incorrectly fold dotless i to ASCII i.
function ruleKey(component: string) {
  return component
    .normalize("NFD")
    .toLowerCase()
    .replace(/[\u00df\u017f\ufb00-\ufb06]/gu, (letter) => letter.toUpperCase().toLowerCase());
}

export function privateName(component: string) {
  const name = ruleKey(component);
  return (
    rules.names.includes(name) ||
    rules.prefixes.some((p) => name.startsWith(p)) ||
    rules.suffixes.some((p) => name.endsWith(p))
  );
}
export const privatePath = (path: string) => path.split("/").some(privateName);
export const generatedDirectory = (name: string) => rules.directories.includes(ruleKey(name));
