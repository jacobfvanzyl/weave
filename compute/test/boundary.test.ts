import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { resolve, dirname, relative, isAbsolute } from "node:path";
import ts from "typescript";
import { parseCommand } from "../index.ts";

const root = resolve(import.meta.dirname, "..");
test("public entries and their type imports stay inside the package", () => {
  const seen = new Set<string>();
  const allowed = new Set(
    Object.keys(JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")).dependencies),
  );
  const visit = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    const source = readFileSync(file, "utf8");
    for (const { fileName } of ts.preProcessFile(source, true, true).importedFiles) {
      if (!fileName.startsWith(".")) {
        assert.ok(
          fileName.startsWith("node:") ||
            [...allowed].some((k) => fileName === k || fileName.startsWith(k + "/")),
          fileName,
        );
        continue;
      }
      const path = resolve(dirname(file), fileName);
      const name = relative(root, path);
      assert.ok(!name.startsWith("..") && !isAbsolute(name), name);
      visit(path);
    }
  };
  for (const name of ["index", "node", "cloud"]) visit(resolve(root, name + ".ts"));
  for (const name of ["engine/pool", "processes/index", "processes/store", "engine/receipts", "engine/queue"])
    assert.ok(seen.has(resolve(root, name + ".ts")), name);
});
test("command validation accepts old callers and rejects authority in arguments", () => {
  const a = { kind: "exec", command: "echo ok", computer: "macbook" } as const;
  assert.deepEqual(parseCommand({ ...a, tree: null }), a);
  assert.throws(() => parseCommand({ ...a, caller: "person" } as typeof a));
  assert.throws(() => parseCommand({ ...a, revision: 4 }));
});
