import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { authorized, inspect, select } from "./selection.ts";

test("negotiated paths are checked against current Git rules and checkout identity", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "weave-selection-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync("/usr/bin/git", args, {
      cwd: root,
      env: { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", HOME: root },
    });
  git("init", "-q", "-b", "test");
  writeFileSync(join(root, "tracked"), "content");
  writeFileSync(join(root, "new file"), "content");
  git("add", "tracked");
  const source = inspect(root);
  authorized(source, ["new file", "tracked", "result"]);
  writeFileSync(join(root, ".git/info/exclude"), "tracked\nnew file\nresult\n");
  authorized(source, ["tracked"]);
  for (const path of ["new file", "result", ".git/config", "../outside"]) {
    assert.throws(() => authorized(source, [path]));
  }
  symlinkSync("tracked", join(root, "link"));
  assert.throws(() => authorized(source, ["link"]));
  assert.throws(() => select(source));
  git("symbolic-ref", "HEAD", "refs/heads/other");
  assert.throws(() => authorized(source, ["tracked"]), /branch changed/);
});
