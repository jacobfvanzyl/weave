// Package only the production authority. No fixtures, local PandoFS
// backend or development configuration are dependencies of this graph.
import { build } from "esbuild";
import { writeFile, mkdir } from "node:fs/promises";
import { resolve } from "node:path";

const config = await build({
  absWorkingDir: resolve(import.meta.dirname, ".."),
  entryPoints: ["cloud/entry.ts"],
  format: "esm",
  external: ["cloudflare:*", "node:*"],
  bundle: true,
  platform: "neutral",
  conditions: ["workerd", "worker", "browser"],
  metafile: true,
  write: false,
});
const banned = /^(?:cloud\/test\/|native\/fixture\.ts|\.\.\/pandofs\/|test\/|worker\/model\.ts)/;
for (const path of Object.keys(config.metafile.inputs)) {
  if (banned.test(path)) throw Error("Development dependency in production Worker: " + path);
}
const dir = resolve(import.meta.dirname, "../../cloud/dist");
await mkdir(dir, { recursive: true });
await writeFile(resolve(dir, "worker.mjs"), config.outputFiles[0].contents);
