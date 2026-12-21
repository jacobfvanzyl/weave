import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";
import ts from "typescript";

const root = resolve(import.meta.dirname, "..");
const entries = [
  "../compute/processes/index.ts",
  "../compute/processes/grants/index.ts",
  "../compute/engine/pool.ts",
  "test/process-client.test.ts",
];
const runtime = /(?:^|\/)(?:native\/|@earendil-works\/|pi-durable(?:\/|$))/;

test("the execution service and standalone client cannot import Pi, including through types", async () => {
  // Type-only imports disappear from the bundle. Follow them from the
  // client, service and pool so they cannot acquire a journal dependency.
  const seen = new Set<string>();
  function visit(file: string) {
    if (seen.has(file)) return;
    seen.add(file);
    const { importedFiles } = ts.preProcessFile(readFileSync(file, "utf8"), true, true);
    for (const { fileName } of importedFiles) {
      const local = fileName.startsWith(".");
      const path = local ? resolve(dirname(file), fileName) : fileName;
      assert.doesNotMatch(
        local ? relative(root, path) : path,
        runtime,
        relative(root, file) + " imports " + fileName,
      );
      if (local && path.endsWith(".ts")) visit(path);
    }
  }
  for (const entry of entries) visit(resolve(root, entry));
  assert.ok(seen.has(resolve(root, "../compute/contract/service.ts")));

  // Also inspect the actual runtime graph, including package dependencies.
  const { metafile } = await build({
    absWorkingDir: root,
    entryPoints: entries,
    platform: "node",
    format: "esm",
    bundle: true,
    metafile: true,
    write: false,
    outdir: "out",
  });
  for (const path of Object.keys(metafile.inputs)) assert.doesNotMatch(path, runtime);
});
