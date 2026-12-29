// Package only the production authority. No fixtures, local PandoFS
// backend or development configuration are dependencies of this graph.
import { build } from "esbuild";
import { gzipSync } from "node:zlib";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { resolve } from "node:path";

const binary = resolve(
  import.meta.dirname,
  "../../compute/runtime/target/x86_64-unknown-linux-musl/release/weave-runtime",
);
const config = await build({
  define: { WEAVE_COPY_GZIP: JSON.stringify(gzipSync(await readFile(binary)).toString("base64")) },
  absWorkingDir: resolve(import.meta.dirname, ".."),
  entryPoints: ["../pandofs/cloud/production.ts"],
  tsconfig: "../pandofs/dist/production.json",
  format: "esm",
  external: ["cloudflare:*", "node:*"],
  bundle: true,
  platform: "neutral",
  mainFields: ["module", "main"],
  conditions: ["workerd", "worker", "browser"],
  metafile: true,
  write: false,
});
const banned =
  /^(?:cloud\/test\/|native\/fixture\.ts|test\/|worker\/model\.ts|\.\.\/pandofs\/cloud\/(?:contract|worker|repository|objects|service)\b)/;
for (const path of Object.keys(config.metafile.inputs)) {
  if (banned.test(path)) throw Error("Development dependency in production Worker: " + path);
}
if (!Object.keys(config.metafile.inputs).some((path) => path.endsWith("/service/private/index.ts")))
  throw Error("Missing pinned private PandoFS implementation");
const dir = resolve(import.meta.dirname, "../../cloud/dist");
await mkdir(dir, { recursive: true });
await writeFile(resolve(dir, "worker.mjs"), config.outputFiles[0].contents);
