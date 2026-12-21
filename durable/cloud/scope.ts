import type { Database } from "../../compute/engine/database.ts";
import type { Copies } from "./checkout.ts";
import { computerOnly as local } from "../../compute/processes/commands.ts";

// Store the Computer-only route alongside historical tree routes. It cannot
// be named by the Project API or used as a storage or file authority.
export { local };

export function launchHead(tree: string, copies: Copies) {
  return {
    forLaunch: () =>
      tree === local.id ? Promise.resolve({ revision: 0, revisionId: "" }) : copies.current(),
  };
}

// Random, stable per installation. Never accept a path from an exec caller.
export function scratch(db: Database, installation: string) {
  db.exec("CREATE TABLE IF NOT EXISTS compute_scratch (installation TEXT PRIMARY KEY, folder TEXT UNIQUE)");
  db.prepare("INSERT OR IGNORE INTO compute_scratch VALUES (?,?)").run(installation, crypto.randomUUID());
  const id = String(
    db.prepare("SELECT folder FROM compute_scratch WHERE installation=?").get(installation)!.folder,
  );
  if (!/^[a-f0-9-]{36}$/.test(id)) throw Error("Invalid private Computer directory");
  return id;
}

export type Scope = { id: string; name: string };
export const personal: Scope = { id: "working", name: "Working Tree" };
