// Build a measurement-only Direct module. No changes to the installed adapter,
// native verifier, or global Node builtins. Run from the Weave root.
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { writeFileSync } from "node:fs";

const { build } = createRequire(resolve("durable/package.json"))("esbuild");
const root = import.meta.dirname;
const source = resolve(process.env.PANDOFS_SOURCE ?? "../pandofs");
const { outputFiles } = await build({
  stdin: {
    resolveDir: root,
    contents: `import { Direct as Base } from "./index.ts";
      import { profile } from "./profile-hooks.mjs";
      export const Direct = profile(Base);`,
  },
  alias: {
    "@pandofs/contracts/continuous": join(source, "contracts/continuous.ts"),
    "@pandofs/contracts/pending": join(source, "service/pending/index.ts"),
    "@pandofs/contracts/hosted": join(source, "service/attachment/index.ts"),
  },
  plugins: [
    {
      name: "direct-profile",
      setup(builder) {
        // Only wrap the three Peer/selection imports in Direct and the two
        // system modules in selection. The hooks import the original functions.
        builder.onResolve({ filter: /.*/ }, ({ importer, path }) => {
          if (
            (importer === join(root, "index.ts") &&
              ["./helper.ts", "./selection.ts", "./connected.ts"].includes(path)) ||
            (importer === join(root, "selection.ts") && ["node:fs", "node:child_process"].includes(path))
          )
            return { path: join(root, "profile-hooks.mjs") };
        });
      },
    },
  ],
  bundle: true,
  format: "esm",
  platform: "node",
  write: false,
});
writeFileSync(process.env.DIRECT_MODULE, outputFiles[0].contents, { flag: "wx", mode: 0o600 });
