import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  bindEnvironment,
  resolveEnvironment,
  reviewEnvironment,
  type Requirements,
} from "../../compute/engine/environment.ts";
import { bootstrap, systemPath } from "../../compute/engine/bootstrap.ts";

function native(name: string) {
  return { name, sha256: createHash("sha256").update(name).digest("hex") };
}
const input = {
  tree: "shared",
  personal: { id: "personal", version: "a1", setup: "echo private-default" },
  environment: {
    id: "typescript",
    version: "12",
    tools: [native("node"), native("npm")],
    setup: "echo private-config",
  },
  project: { id: "example", version: "2", setup: "echo project-script" },
};

test("review binds exact Project setup, layered inputs and tree before command approval", () => {
  const review = reviewEnvironment(input);
  assert.equal(review.project?.setup, input.project.setup);
  const trust = { tree: input.tree, project: input.project.id, version: review.environment.version };
  assert.throws(() => resolveEnvironment(input), /trust/i);
  const plan = resolveEnvironment(input, trust);
  assert.deepEqual(plan.environment, review.environment);
  assert.equal(plan.environment.id, input.environment.id);
  assert.match(plan.environment.version, /^weave-env-v1:[0-9a-f]{64}$/);
  assert.doesNotMatch(JSON.stringify(plan), /project-script|private-default|private-config/);
  for (const change of [
    { tree: "other" },
    { project: { ...input.project, id: "another" } },
    { project: { ...input.project, setup: input.project.setup + "\n" } },
    { personal: { ...input.personal, version: "a2" } },
    { environment: { ...input.environment, tools: [native("node")] } },
  ]) {
    const next = { ...input, ...change };
    assert.notEqual(reviewEnvironment(next).environment.version, trust.version);
    assert.throws(() => resolveEnvironment(next, trust), /trust/i);
  }
  assert.throws(() => resolveEnvironment(input, { ...trust, tree: "other" }), /trust/i);
  assert.throws(() => resolveEnvironment(input, { ...trust, project: "other" }), /trust/i);
});

test("canonical software pins are portable and a base contains only reusable native requirements", () => {
  const { tree, environment } = input;
  const plan = resolveEnvironment({ tree, environment });
  const reversed = { ...environment, tools: environment.tools.toReversed() };
  assert.deepEqual(resolveEnvironment({ tree, environment: reversed }).environment, plan.environment);
  const other = resolveEnvironment({
    ...input,
    tree: "other",
    environment: {
      ...reversed,
      setup: "echo private-updated",
      tools: [...reversed.tools, { ...native("built"), installed: true }],
    },
    project: { id: "example", version: "22", tools: [native("secret-tool")] },
  });
  assert.equal(other.base.version, plan.base.version);
  assert.deepEqual(other.base, { version: plan.base.version, tools: environment.tools });
  assert.notEqual(other.environment.version, plan.environment.version);
});

test("a copied review, a substituted placement and mutated inputs cannot supply setup", () => {
  const source = structuredClone(input);
  const review = reviewEnvironment(source);
  assert.equal(Reflect.set(review.project!, "setup", "echo misleading"), false);
  assert.equal(Reflect.set(review, "tree", "replacement"), false);
  const plan = resolveEnvironment(source, {
    tree: source.tree,
    project: source.project.id,
    version: review.environment.version,
  });
  source.project.setup = "echo replacement";
  source.environment.tools[0].name = "replacement";
  const definition = bindEnvironment(plan, plan);
  assert.equal(definition.scripts.at(-1), input.project.setup);
  assert.equal(definition.pins[0].name, "node");
  assert.throws(() => bindEnvironment(plan, review), /Resolved Environment/);
  assert.throws(() => bindEnvironment(plan, structuredClone(plan)), /Resolved Environment/);
  assert.throws(() => bindEnvironment({ ...plan, tree: "other" }, plan), /Resolved Environment/);
  assert.throws(
    () => bindEnvironment({ ...plan, environment: input.environment }, plan),
    /Invalid Environment/,
  );
  const extra = { ...plan.environment, setup: "echo injected" };
  assert.throws(() => bindEnvironment({ ...plan, environment: extra }, plan), /Invalid Environment/);
});

test("verify the native base before running any setup and reject a shadowed tool or wrong marker on restart", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "weave-base-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const exec = (script: string) =>
    spawnSync("/bin/bash", ["--noprofile", "--norc", "-s"], {
      cwd,
      encoding: "utf8",
      env: {},
      input: script,
      timeout: 5000,
    });
  const cat = systemPath
    .split(":")
    .map((path) => join(path, "cat"))
    .find(existsSync)!;
  const valid = { name: "cat", sha256: createHash("sha256").update(readFileSync(cat)).digest("hex") };
  for (const tool of [native("cat"), native("missing-weave-program"), valid]) {
    const directory = "weave-env-" + crypto.randomUUID();
    const home = join(cwd, directory);
    mkdirSync(home, { mode: 0o700 });
    const plan = resolveEnvironment({
      tree: "tree",
      personal: { id: "p", version: "1", setup: "printf once >> count" },
      environment: { id: "base", version: "1", tools: [tool] },
    });
    const definition = bindEnvironment(plan, plan);
    const result = exec(bootstrap(definition, { directory, create: true }).script);
    if (tool !== valid) {
      assert.notEqual(result.status, 0);
      assert.equal(result.stdout, "");
      assert.ok(!existsSync(join(home, "count")));
      continue;
    }
    const check = bootstrap(definition, { directory, create: false }).script;
    assert.equal(result.stdout, "weave-ready\n");
    assert.equal(exec(check).status, 0);
    const shadow = join(home, "bin", "cat");
    writeFileSync(shadow, "#!/bin/bash\ntouch ran", { mode: 0o700 });
    assert.notEqual(exec(check).status, 0);
    assert.ok(!existsSync(join(home, "ran")));
    rmSync(shadow);
    writeFileSync(join(home, ".ready"), "other");
    assert.notEqual(exec(check).status, 0);
    assert.equal(readFileSync(join(home, "count"), "utf8"), "once");
  }
});

test("stdin preserves literal Project bytes and a partial setup cannot acknowledge success", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "weave home ' "));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const directory = "weave-env-" + crypto.randomUUID();
  const home = join(cwd, directory);
  mkdirSync(home, { mode: 0o700 });
  const content = "λ ' quoted $(touch unexpected) $HOME \\ \n";
  const source = {
    tree: "fixture",
    environment: { id: "build", version: "1" },
    project: { id: "app", version: "1", setup: "cat > text <<'LITERAL'\n" + content + "LITERAL\n" },
  };
  const review = reviewEnvironment(source);
  const plan = resolveEnvironment(source, {
    tree: "fixture",
    project: "app",
    version: review.environment.version,
  });
  const { script } = bootstrap(bindEnvironment(plan, plan), { directory, create: true });
  const run = (input: string) =>
    spawnSync("/bin/bash", ["--noprofile", "--norc", "-s"], {
      cwd,
      env: {},
      input,
      encoding: "utf8",
      timeout: 5000,
    });
  const partial = run(script.slice(0, script.indexOf("LITERAL")));
  assert.notEqual(partial.status, 0);
  assert.equal(partial.stdout, "");
  assert.equal(existsSync(join(home, "bin")), false);
  const completed = run(script);
  assert.equal(completed.status, 0);
  assert.equal(completed.stdout, "weave-ready\n");
  assert.equal(readFileSync(join(home, "text"), "utf8"), content);
  assert.equal(existsSync(join(home, "unexpected")), false);
});

test("ambiguous pins, undeclared input, secret injection and malformed scripts fail before provisioning", () => {
  const { tree, environment } = input;
  for (const extra of [
    { tools: [{ ...native("node"), sha256: "a".repeat(64) }] },
    { tools: [native("../bad")] },
    { tools: [native("foo;touch")] },
    { tools: [{ ...native("x"), url: "https://credential@host" }] },
    { tools: [{ ...native("x"), sha256: "latest" }] },
    { setup: "bad\u0000command" },
    { setup: "\ud800" },
    { setup: "a".repeat(65537) },
    { trust: true },
    { env: { TOKEN: "bad" } },
    { postStart: "touch file" },
  ]) {
    assert.throws(() =>
      reviewEnvironment({ tree, environment, project: { id: "p", version: "1", ...extra } } as Requirements),
    );
  }
  assert.throws(() => reviewEnvironment({ ...input, image: "used-checkpoint" } as Requirements));
});
