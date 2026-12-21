// Git and the helper run in fresh processes with no owner pairing, remote
// credentials or real source tree. The fake origin is another local directory.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { promisify } from "node:util";
import type { privateTree } from "./private.ts";

// Read only the header in the fault injector, before production validates it.
const inspectPage = `
async function envelope(req) {
  const body = await req.clone().arrayBuffer();
  if (req.headers.get("content-type")==="application/json")
    return JSON.parse(new TextDecoder().decode(body));
  const n = new DataView(body).getUint32(0);
  return JSON.parse(new TextDecoder().decode(new Uint8Array(body, 4, n))).page;
}
`;

// The second publication renames a regular and a split file at the
// exact previous head. Reject re-sending a body or asking the Worker to
// enumerate files for a one-way publication with known full coverage.
export function renames(): Fault {
  return (config) => {
    const modules = config.manifest!.modules;
    modules["production.mjs"] = modules["pilot.mjs"];
    modules["pilot.mjs"] = {
      type: "esm",
      contents: `
      import worker from "./production.mjs";
      ${inspectPage}
      export { Authority, Compute, Dispatcher, Tree, ModelGrant } from "./production.mjs";
      let regular=false;
      let parts=new Set();
      export default { async fetch(req, env, ctx) {
        if (new URL(req.url).pathname !== "/mcp/worktree") return worker.fetch(req,env,ctx);
        const a = (await envelope(req)).request;
        if(a?.base?.revision===2){
          if(a.kind==="part" || a.kind==="manifest") return new Response(null,{status:400});
          if(a.kind==="reusePart" && a.path==="moved-large" && a.sourcePath==="large" && !("data" in a))
            parts.add(a.index);
          for(const c of a.changes ?? []){
            if(c.kind==="put") return new Response(null,{status:400});
            if(c.kind==="reuse" && c.path==="moved" && c.sourcePath==="input" && !("data" in c)) regular=true;
          }
          if(a.kind==="publish" && !(regular && parts.has(0) && parts.has(1))) return new Response(null,{status:400});
        }
        return worker.fetch(req,env,ctx);
      }};
    `,
    };
  };
}

// An existing packed Dispatcher predates binary pages and source references.
// Keep the real auth and commit paths but suppress only the new capabilities.
export const legacyTransfer: Fault = (config) => {
  const modules = config.manifest!.modules;
  modules["production.mjs"] = modules["pilot.mjs"];
  modules["pilot.mjs"] = {
    type: "esm",
    contents: `
   import worker from "./production.mjs";
   export { Authority, Compute, Dispatcher, Tree, ModelGrant } from "./production.mjs";
   export default { async fetch(req,env,ctx){
     if(new URL(req.url).pathname!=="/mcp/worktree")return worker.fetch(req,env,ctx);
     if(req.headers.get("Content-Type")!=="application/json")return new Response(null,{status:400});
     const p=await req.clone().json();
     if(p.request?.kind==="reusePart"||p.request?.changes?.some(c=>c.kind==="reuse"))
       return new Response(null,{status:400});
     const altered=new Request(req);
     altered.headers.set("Accept","application/json");
     const response=await worker.fetch(altered,env,ctx);
     if(!response.ok)return response;
     const data=await response.json();
     if(data.features)delete data.features.reuse;
     return Response.json(data);
   }};
 `,
  };
};

// Lose the original command result after Compute has accepted the launch.
// A renewed transfer after a Worker restart must observe the same job.
export const loseLaunch: NonNullable<Parameters<typeof privateTree>[1]> = (config) => {
  const modules = config.manifest!.modules;
  modules["production.mjs"] = modules["pilot.mjs"];
  modules["pilot.mjs"] = {
    type: "esm",
    contents: `
      import worker from "./production.mjs";
      ${inspectPage}
      export { Authority, Compute, Dispatcher, Tree, ModelGrant } from "./production.mjs";
      export default { async fetch(req, env, ctx) {
        if (new URL(req.url).pathname !== "/mcp/worktree") return worker.fetch(req,env,ctx);
        const step = (await envelope(req)).request;
        const response = await worker.fetch(req,env,ctx);
        if (response.ok && step?.kind==="command" && !step.observe) return new Response(null,{status:503});
        return response;
      }};
    `,
  };
};

// Simulate an acknowledged stage whose response was lost, then an outage
// from the commit response all the way through the first proof lookup.
export const loseReplies: NonNullable<Parameters<typeof privateTree>[1]> = (config) => {
  const modules = config.manifest!.modules;
  modules["production.mjs"] = modules["pilot.mjs"];
  modules["pilot.mjs"] = {
    type: "esm",
    contents: `
      import worker from "./production.mjs";
      ${inspectPage}
      export { Authority, Compute, Dispatcher, Tree, ModelGrant } from "./production.mjs";
      let staged = false, committed = false;
      export default { async fetch(req, env, ctx) {
        if (new URL(req.url).pathname !== "/mcp/worktree") return worker.fetch(req,env,ctx);
        const action = (await envelope(req)).request?.kind;
        const response = await worker.fetch(req,env,ctx);
        if (response.ok && action==="stage" && !staged) {
          staged = true;
          return new Response(null,{status:503});
        }
        if (response.ok && action==="publish") committed = true;
        if (committed && (action==="publish" || action==="proof")) return new Response(null,{status:503});
        return response;
      }};
    `,
  };
};

// The third pack reached storage but its response was lost. In the
// deletion case, also interrupt the publication after it was accepted.
type Fault = NonNullable<Parameters<typeof privateTree>[1]>;
function interruptedPack(deletions: boolean): Fault {
  return (config) => {
    const modules = config.manifest!.modules;
    modules["production.mjs"] = modules["pilot.mjs"];
    modules["pilot.mjs"] = {
      type: "esm",
      contents: `
      import worker from "./production.mjs";
      ${inspectPage}
      export { Authority, Compute, Dispatcher, Tree, ModelGrant } from "./production.mjs";
      const deletions = ${deletions};
      const seen = new Set();
      const stored = new Set();
      let removing;
      export default { async fetch(req, env, ctx) {
        if (new URL(req.url).pathname !== "/mcp/worktree") return worker.fetch(req,env,ctx);
        const action = (await envelope(req)).request;
        const pack = action?.kind === "pack";
        if (deletions && pack && action.changes.every(c => c.kind === "delete")) removing = action.operation;
        const targeted = !deletions || (removing && action?.operation === removing);
        if (targeted && pack) {
          const key = action.operation + "-" + action.index;
          if (seen.has(key)) return new Response(null,{status:400});
          seen.add(key);
        }
        const response = await worker.fetch(req,env,ctx);
        if (targeted && response.ok && pack) {
          stored.add(action.index);
          if (action.index===2) {
            // Four pages including the lost one must have reached storage.
            for (let i=0; i<300 && ![0,1,3].every(n=>stored.has(n)); i++) await new Promise(r=>setTimeout(r,25));
            return new Response(null,{status:[0,1,3].every(n=>stored.has(n)) ? 503 : 400});
          }
        }
        if(targeted && response.ok && deletions && action?.kind==="publish") return new Response(null,{status:503});
        return response;
      }};
    `,
    };
  };
}
export const losePack = interruptedPack(false);
export const loseDeleteReplies = interruptedPack(true);

// The first request did not reach storage, while the second succeeded.
// Make a blind retransmission of that second pack fail the test.
export const packGap: typeof losePack = (config) => {
  const modules = config.manifest!.modules;
  modules["production.mjs"] = modules["pilot.mjs"];
  modules["pilot.mjs"] = {
    type: "esm",
    contents: `
      import worker from "./production.mjs";
      ${inspectPage}
      export { Authority, Compute, Dispatcher, Tree, ModelGrant } from "./production.mjs";
      let retry = false, second = false;
      export default { async fetch(req, env, ctx) {
        if (new URL(req.url).pathname !== "/mcp/worktree") return worker.fetch(req,env,ctx);
        const a = (await envelope(req)).request;
        if (a?.kind === "probePack") retry = true;
        if (a?.kind === "pack" && a.index === 0 && !retry) {
          // Ensure a later page reached storage before the missing page
          // fails. A fast failure may otherwise prevent that admission.
          for (let i=0; i<300 && !second; i++) await new Promise(r=>setTimeout(r,25));
          return new Response(null,{status:second ? 503 : 400});
        }
        if (a?.kind === "pack" && a.index===1 && second) return new Response(null,{status:400});
        const response = await worker.fetch(req,env,ctx);
        if (a?.kind === "pack" && a.index===1 && response.ok) second=true;
        return response;
      }};
    `,
  };
};

export async function gitWorktree(t: TestContext, origin: string) {
  const home = await mkdtemp(join(tmpdir(), "weave-worktree-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const remote = join(home, "remote");
  const root = join(home, "clone");
  const other = join(home, "linked");
  const state = join(home, "weave/client");
  const env = {
    HOME: home,
    XDG_STATE_HOME: home,
    PATH: "/usr/bin:/bin",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_OPTIONAL_LOCKS: "0",
  };
  const run = promisify(execFile);
  const git = async (cwd: string, ...args: string[]) =>
    (
      await run("/usr/bin/git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], {
        cwd,
        env,
      })
    ).stdout;
  await mkdir(remote);
  await git(remote, "init", "-b", "main");
  await writeFile(join(remote, "obsolete"), "gone");
  await git(remote, "add", ".");
  await git(remote, "commit", "-qm", "main");
  await git(remote, "switch", "-c", "feature");
  await writeFile(join(remote, ".gitignore"), "ignored\n");
  await writeFile(join(remote, ".env"), "SYNTHETIC_PRIVATE");
  await writeFile(join(remote, "input"), "feature");
  await writeFile(
    join(remote, "build.sh"),
    "#!/bin/sh\nset -eu\ntest ! -e .git && test ! -e .env && test ! -e ignored && test ! -e extra && test ! -e obsolete || exit 3\ncat input | tee report\n",
  );
  await git(remote, "add", ".");
  await git(remote, "commit", "-qm", "branch");
  await git(home, "clone", "--no-local", "-q", "--branch", "feature", remote, root);
  await git(root, "worktree", "add", "--detach", other, "HEAD");
  await writeFile(join(root, "input"), "staged");
  await git(root, "add", "input");
  await writeFile(join(root, "input"), "dirty");
  await chmod(join(root, "build.sh"), 0o755);
  await writeFile(join(root, "extra"), "untracked");
  await writeFile(join(root, "ignored"), "ignored");
  await rm(join(root, "obsolete"));
  const snapshot = async () => ({
    index: await readFile(join(root, ".git/index")),
    head: await git(root, "rev-parse", "HEAD"),
    status: await git(root, "status", "--porcelain"),
    files: await readdir(root),
  });
  const helper = async (cwd: string, ...args: string[]) => {
    const { stdout } = await run(process.env.WEAVE_TEST_TREE_CLI!, ["projects", "publish", ".", ...args], {
      cwd,
      env,
      timeout: 60_000,
    });
    assert.ok(!stdout.includes(home) && !stdout.includes("SYNTHETIC_PRIVATE") && !stdout.includes("staged"));
    return JSON.parse(stdout);
  };
  const prepare = (cwd = root) => helper(cwd, "--origin", origin);
  const publish = (request: string, cwd = root) => helper(cwd, "--request", request);
  const inspected = async (full = false) => {
    const { stdout, stderr } = await run(
      process.env.WEAVE_TEST_TREE_CLI!,
      ["projects", "publish", ".", "--origin", origin, "--progress", "json"],
      {
        cwd: root,
        env: full ? { ...env, WEAVE_FULL_SCAN: "1" } : env,
        timeout: 60_000,
      },
    );
    const event = JSON.parse(stderr);
    assert.equal(event.phase, "scan");
    assert.doesNotMatch(stderr, /input|extra|anchor|\.env|SYNTHETIC_PRIVATE/);
    return { preview: JSON.parse(stdout), local: event.local };
  };
  const observations: { elapsed: number; value: Record<string, unknown> }[] = [];
  async function roundTrip(args: string[], code = 0, cwd = root) {
    const started = performance.now();
    const proc = run(process.env.WEAVE_TEST_TREE_CLI!, ["projects", "run", ".", ...args], {
      cwd,
      env,
      timeout: process.env.WEAVE_TEST_PACKED ? 480_000 : 75_000,
      maxBuffer: 4 << 20,
    });
    observations.length = 0;
    let data = "";
    if (args.includes("--progress") && args.includes("json"))
      proc.child.stderr!.on("data", (chunk) => {
        data += chunk;
        const lines = data.split("\n");
        data = lines.pop()!;
        for (const line of lines)
          if (line.startsWith("{"))
            observations.push({ elapsed: Math.round(performance.now() - started), value: JSON.parse(line) });
      });
    const { stdout } = await proc.then(
      (result) => {
        assert.equal(code, 0, result.stdout);
        return result;
      },
      (error) => {
        if (!code || error.code !== code || !error.stdout) throw error;
        return error as { stdout: string };
      },
    );
    assert.ok(!stdout.includes(home) && !stdout.includes("SYNTHETIC_PRIVATE"));
    return JSON.parse(stdout);
  }
  const prepareRun = (cwd = root) => roundTrip(["--origin", origin], 0, cwd);
  const resume = (request: string, code = 0, ...flags: string[]) =>
    roundTrip(["--request", request, ...flags], code);
  async function privateState() {
    assert.deepEqual(await readdir(state), ["worktrees"]);
    const dir = join(state, "worktrees");
    assert.equal((await stat(dir)).mode & 0o077, 0);
    for (const name of await readdir(dir)) assert.equal((await stat(join(dir, name))).mode & 0o077, 0);
  }
  return {
    home,
    observations,
    root,
    other,
    prepare,
    publish,
    git,
    helper,
    snapshot,
    privateState,
    inspected,
    prepareRun,
    resume,
    roundTrip,
  };
}

// Hold the first receipt beyond one full client window. A fixed group
// waiting for its slowest page cannot finish this transfer. No upload
// bytes may pass through Dispatcher, or gate/control verbs through Tree.
export const reorderedUpload: Fault = (config) => {
  const modules = config.manifest!.modules;
  modules["production.mjs"] = modules["pilot.mjs"];
  modules["pilot.mjs"] = {
    type: "esm",
    contents: `
      import worker,{Dispatcher as Live} from "./production.mjs";
      ${inspectPage}
      export { Authority, Compute, Tree, ModelGrant } from "./production.mjs";
      export class Dispatcher extends Live {
        fetch(req) {
          if(req.headers.has("Weave-Upload")) return new Response(null,{status:400});
          return super.fetch(req);
        }
      }
      let seventh = false;
      let issued = 0;
      let published = 0;
      export default { async fetch(req,env,ctx){
        if(new URL(req.url).pathname!=="/mcp/worktree") return worker.fetch(req,env,ctx);
        const action=(await envelope(req)).request;
        if(action?.kind==="manifest" && action.base?.revision===1) return new Response(null,{status:400});
        const direct=req.headers.has("Weave-Upload");
        if(["stage","part","reusePart","pack"].includes(action?.kind)!==direct) return new Response(null,{status:400});
        if(action?.kind==="lease" && ++issued>1) return new Response(null,{status:400});
        if(action?.kind==="publish" && (++published>1 || !seventh)) return new Response(null,{status:400});
        const response=await worker.fetch(req,env,ctx);
        if(response.ok && action?.kind==="pack"){
          if(action.index>=6)seventh=true;
          if(action.index===0){
            for(let n=0;n<300 && !seventh;n++)await new Promise(resolve=>setTimeout(resolve,30));
            if(!seventh)return new Response(null,{status:503});
          }
        }
        return response;
      }};
    `,
  };
};

// Stop a receipt on its return path, after the Dispatcher has accepted
// it. A successful unlink must also fence the reply at the Tree itself.
export const holdPartReply: Fault = (config) => {
  const modules = config.manifest!.modules;
  modules["production.mjs"] = modules["pilot.mjs"];
  modules["pilot.mjs"] = {
    type: "esm",
    contents: `
      import worker, { Dispatcher as Live } from "./production.mjs";
      export { Authority, Compute, Tree, ModelGrant } from "./production.mjs";
      export class Dispatcher extends Live {
        waiting = false;
        release;
        async acknowledgeUpload(ack) {
          const accepted = super.acknowledgeUpload(ack);
          if (accepted && ack.kind === "part" && !this.waiting) {
            this.waiting = true;
            await new Promise(resolve => {
              const alarm = setTimeout(resolve, 20000);
              this.release = () => { clearTimeout(alarm); resolve(); };
            });
          }
          return accepted;
        }
        held(release) {
          if (release) this.release?.();
          return this.waiting;
        }
      }
      export default { async fetch(req, env, ctx) {
        if (new URL(req.url).pathname === "/fixture/held")
          return Response.json(await env.DISPATCHERS.getByName("personal").held(req.method==="POST"));
        return worker.fetch(req,env,ctx);
      }};
    `,
  };
};

// Keep the real private token and alter just the reported projection.
// A cooperating client must refuse to commit it. Retry gets the real seal.
export const changeFirstSeal: Fault = (config) => {
  const modules = config.manifest!.modules;
  modules["production.mjs"] = modules["pilot.mjs"];
  modules["pilot.mjs"] = {
    type: "esm",
    contents: `
      import worker from "./production.mjs";
      ${inspectPage}
      export { Authority, Compute, Dispatcher, Tree, ModelGrant } from "./production.mjs";
      let changed=false;
      export default { async fetch(req,env,ctx){
        if(changed || new URL(req.url).pathname !== "/mcp/worktree") return worker.fetch(req,env,ctx);
        const kind=(await envelope(req)).request?.kind;
        const res=await worker.fetch(req,env,ctx);
        if(!res.ok || kind!=="seal") return res;
        changed=true;
        const answer=await res.json();
        answer.value.root="f".repeat(64);
        return Response.json(answer,{headers:{"Weave-Transfer":"binary-v1"}});
      }};
    `,
  };
};
