import { privatePath, generatedDirectory } from "../paths.ts";
import rules from "../paths.json" with { type: "json" };

export const policy = Object.freeze({ ...rules, prefixes: [...rules.prefixes, ".pandofs-weave-"] });
export function safe(path: string) {
  const parts = path.split("/");
  return (
    path.length > 0 &&
    !path.includes("\\") &&
    !/[\p{Cc}]/u.test(path) &&
    !privatePath(path) &&
    !parts.some(
      (c, i) =>
        !c ||
        c === "." ||
        c === ".." ||
        c.toLowerCase().startsWith(".pandofs-weave-") ||
        (i + 1 < parts.length && generatedDirectory(c)),
    )
  );
}
