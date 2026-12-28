// Real workerd HTTP, Durable Objects and SQLite. Only container calls are
// replaced. Never expose this simulator as a remote code execution service.
import { Miniflare, Response } from "miniflare";
import { build } from "esbuild";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import assert from "node:assert/strict";
import { workloads, outputs, materialize } from "../../cloud/sandbox/workload.ts";

export async function simulate(t) {
  const key = randomBytes(32).toString("hex");
  const bundle = await build({
    stdin: {
      resolveDir: join(import.meta.dirname, "../../cloud/sandbox"),
      contents: `
    import main, {Pilot as Real} from "./worker.ts";
    export default main;
    export class Pilot extends Real {
      get engine(){
        const run=(kind,body)=>this.env.MOCK.fetch("https://mock.invalid/"+kind,{method:"POST",body});
        const owner=this.ctx.id.toString();
        return this.fake??={
          running:false,
          start(options){if(options.enableInternet || options.image!=="cloudflare/debian-trixie")throw Error();this.running=true;},
          async setInactivityTimeout(t){if(t!==120000)throw Error();},
          async destroy(){await run("destroy",owner);this.running=false;},
          async inspect(){return this.running?{}:null;},
          async exec(cmd,opts){
            if(!this.running || opts.user!=="1000:1000")throw Error();
            const input=opts.stdin?await new Response(opts.stdin).text():"";
            const response=await run("exec",JSON.stringify({owner,cmd,input}));
            return {async output(){return {exitCode:response.ok?0:1,stdout:await response.arrayBuffer()}}};
          }
        }
      }
    }
  `,
    },
    bundle: true,
    format: "esm",
    platform: "neutral",
    external: ["cloudflare:workers"],
    write: false,
  });
  const dirs = new Map();
  const config = {
    name: "probe",
    compatibilityDate: "2026-12-01",
    manifest: {
      mainModule: "pilot.mjs",
      modulesRoot: import.meta.dirname,
      modules: { "pilot.mjs": { type: "esm", contents: bundle.outputFiles[0].text } },
    },
    exports: { Pilot: { type: "durable-object", storage: "sqlite" } },
    env: {
      PILOT_KEY: { type: "text", value: key },
      EXPIRES: { type: "text", value: String(Date.now() + 600000) },
      BOXES: { type: "durable-object", worker: "probe", exportName: "Pilot" },
      MOCK: {
        type: "fetcher",
        async handler(req) {
          if (new URL(req.url).pathname === "/destroy") {
            const id = await req.text();
            if (dirs.has(id)) rmSync(dirs.get(id), { recursive: true, force: true });
            dirs.delete(id);
            return new Response();
          }
          const { owner, cmd, input } = await req.json();
          const [exe, ...args] = cmd;
          if (exe === "mkdir") {
            assert.ok(!dirs.has(owner));
            dirs.set(owner, mkdtempSync("/tmp/wve381-cf-"));
            return new Response();
          }
          const cwd = dirs.get(owner);
          assert.ok(cwd);
          if (exe === "node") assert.deepEqual(args, ["-e", materialize]);
          else if (exe === "cat") assert.ok(args.length === 1 && Object.values(outputs).includes(args[0]));
          else {
            assert.equal(exe, "/bin/bash");
            assert.deepEqual(args.slice(0, -1), ["--noprofile", "--norc", "-c"]);
            assert.ok(Object.values(workloads).includes(args.at(-1)));
          }
          try {
            return new Response(
              execFileSync(exe === "node" ? process.execPath : exe, args, {
                input,
                cwd,
                env: { HOME: cwd, PATH: dirname(process.execPath) + ":/usr/bin:/bin" },
                timeout: 10000,
                stdio: "pipe",
              }),
            );
          } catch {
            return new Response(null, { status: 422 });
          }
        },
      },
    },
  };
  const persist = mkdtempSync("/tmp/wve381-store-");
  const mf = new Miniflare({
    host: "127.0.0.1",
    port: 0,
    cf: false,
    workers: [{ config }],
    resourcePersistencePath: persist,
  });
  t.after(async () => {
    await mf.dispose();
    rmSync(persist, { recursive: true, force: true });
    for (const d of dirs.values()) rmSync(d, { recursive: true, force: true });
  });
  return (path, body, auth = key) =>
    mf.dispatchFetch("https://pilot.invalid" + path, {
      method: "POST",
      headers: { Authorization: "Bearer " + auth },
      body,
    });
}
