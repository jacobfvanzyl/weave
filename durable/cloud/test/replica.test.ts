import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join, basename } from "node:path";
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
  chmod,
  stat,
  link,
} from "node:fs/promises";
import { randomUUID, randomBytes } from "node:crypto";
import { PublicationConflict } from "../../../compute/contract/index.ts";
import { replica } from "../replica/transfer.ts";
import { attachmentDelta } from "../replica/delta.ts";
import { source, privateSession } from "./replica.ts";
import { compare, sha, type Store, type Entry, type Change } from "../replica/store.ts";
import { initializeTransfers, blockedCapture } from "../transfer.ts";
import { TransferPending } from "../../../compute/engine/receipts.ts";

async function fixture(t: TestContext, requests?: number, permanent = false) {
  const cwd = await mkdtemp(join(tmpdir(), "weave-replica-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const session = privateSession(cwd);
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  initializeTransfers(db, true);
  const data = new Map<string, { bytes: Buffer; executable: boolean }>();
  const pin = () => ({ revision: stats.revision, revisionId: sha("base-" + stats.revision) });
  const stats = {
    revision: 1,
    manifests: 0,
    reads: 0,
    pulled: 0,
    pushed: 0,
    stages: 0,
    lose: 0,
    unconfirmed: false,
    corrupt: false,
    conflict: false,
    interruptRead: -1,
  };
  const record = (path: string): Entry => {
    const f = data.get(path)!;
    return { path, id: sha(f.bytes), size: f.bytes.length, executable: f.executable };
  };
  const parts = new Map<string, Buffer>();
  const pages = new Map<string, Change[]>();
  const store: Store = {
    current: async () => pin(),
    async manifest({ cursor }) {
      stats.manifests++;
      const keys = Array.from(data.keys()).sort(compare);
      const start = Number(cursor ?? 0);
      return {
        files: keys.slice(start, start + 37).map(record),
        next: start + 37 < keys.length ? String(start + 37) : null,
      };
    },
    async readFiles({ requests }) {
      stats.reads++;
      assert.ok(requests.length <= 64);
      if (stats.pulled === stats.interruptRead) {
        stats.interruptRead = -1;
        throw Error("lost read");
      }
      return requests.map(({ path, offset, length }) => {
        stats.pulled += length;
        const bytes = Buffer.from(data.get(path)!.bytes.subarray(offset, offset + length));
        if (stats.corrupt) bytes[0] ^= 1;
        return { ...record(path), offset, bytes };
      });
    },
    async stagePart(input) {
      assert.ok("bytes" in input);
      const { bytes } = input;
      stats.pushed += bytes.length;
      parts.set(sha(bytes), Buffer.from(bytes));
      return { part: sha(bytes) };
    },
    async stage({ changes, previous }) {
      const token = sha(
        JSON.stringify([previous, changes.map((c) => (c.kind === "put" ? [c.path, sha(c.bytes)] : c))]),
      );
      for (const change of changes) if (change.kind === "put") stats.pushed += change.bytes.length;
      pages.set(token, [...(previous ? pages.get(previous)! : []), ...changes]);
      stats.stages++;
      if (stats.lose === stats.stages) throw Error("lost stage reply");
      return { token };
    },
    async commit({ token, base }) {
      if (stats.conflict) return { kind: "conflict" };
      if (stats.revision === base.revision) {
        const before = new Map(data);
        for (const change of pages.get(token)!) {
          if (change.kind === "copy") {
            const f = before.get(change.source.path)!;
            assert.equal(sha(f.bytes), change.source.id);
            data.set(change.path, { bytes: Buffer.from(f.bytes), executable: f.executable });
          }
          if (change.kind === "delete") data.delete(change.path);
          if (change.kind === "chmod") data.get(change.path)!.executable = change.executable;
          if (change.kind === "put")
            data.set(change.path, { bytes: Buffer.from(change.bytes), executable: change.executable });
          if (change.kind === "parts") {
            const bytes = Buffer.concat(change.parts.map((id) => parts.get(id)!));
            assert.equal(sha(bytes), change.id);
            data.set(change.path, { bytes, executable: change.executable });
          }
        }
        stats.revision++;
      }
      return { kind: "published", head: pin() };
    },
    async proof() {
      return stats.unconfirmed ? null : pin();
    },
  };
  const stage = () => replica(db, store, "machine", source, requests, permanent);
  const dir = join(cwd, basename(stage().directory));
  const install = (key: string) => stage().install(key, stats.revision, session);
  const put = (path: string, bytes: Buffer, executable = false) => data.set(path, { bytes, executable });
  const capture = (key: string, at: number) => stage().capture(key, at, "test-" + key, session);
  return { db, data, stats, cwd, dir, put, install, capture, stage, session, store, record };
}

test("an attachment delta skips equal subtrees and follows paginated UTF-8 siblings", async () => {
  const visits: string[] = [];
  const file = (path: string, executable = false) => ({
    kind: "file" as const,
    path,
    id: sha(path),
    size: 4,
    executable,
  });
  const dir = (path: string) => ({ kind: "directory" as const, path, id: sha("dir/" + path) });
  const delta = await attachmentDelta("before", "after", "root", async (id, path, offset) => {
    visits.push(path);
    assert.notEqual(path, "same");
    const before = id === "before";
    const items = path
      ? [file(path + "/inner")]
      : [
          before ? dir("a") : file("a"),
          before ? file("b") : dir("b"),
          file("mode", before),
          dir("same"),
          file("π"),
          file("𐐀"),
        ];
    return { items: items.slice(offset, offset + 2), more: offset + 2 < items.length };
  });
  assert.deepEqual(delta?.remove, ["b", "a/inner"]);
  assert.deepEqual(
    delta?.files.map((e) => e.path),
    ["a", "mode", "b/inner"],
  );
  assert.equal(visits.length, 8);
  assert.equal(
    await attachmentDelta("old", "new", "large", async (id, _, offset) => {
      if (id === "old") return { items: [], more: false };
      return {
        items: Array.from({ length: 512 }, (_, i) => file(String(offset + i).padStart(6, "0"))),
        more: true,
      };
    }),
    null,
  );
  await assert.rejects(
    attachmentDelta("old", "new", "invalid", async () => ({ items: [], more: true })),
    /page/,
  );
});

test("a confirmed attachment applies only the proven delta after restart and ignores a forged index", async (t) => {
  const { store, stats, data, stage, dir, put, record, install, capture, db, session } = await fixture(t);
  put("a", Buffer.from("old"));
  put("lib/α", Buffer.from("keep"));
  put("source", Buffer.from("before"));
  await install("first");
  await capture("first", 1);
  const { ino } = await stat(join(dir, "lib/α"));
  await writeFile(dir + ".index", "forged");
  await writeFile(join(dir, ".env"), "local");
  const { pulled, manifests } = stats;
  data.delete("source");
  put("moved", Buffer.from("before"), true);
  put("a", Buffer.from("new"));
  put("lib/α", Buffer.from("keep"), true);
  stats.revision++;
  // PFS1 directory proofs from @pandofs/contracts.encode, including
  // a UTF-8 child, a chmod, a rename with chmod and the empty tree.
  const root = "e44d268887982ea9fe3afe505b0c14012527e4d62686c26508da69c9c9a82137";
  const patch = {
    from: sha("base-1"),
    to: sha("base-2"),
    root,
    remove: ["source"],
    files: ["a", "moved", "lib/α"].map(record),
  };
  store.attachmentDelta = async () => ({ ...patch, from: sha("different") });
  await assert.rejects(install("mismatch"), /Wrong attachment revisions/);
  store.attachmentDelta = async () => ({ ...patch, files: patch.files.slice(1) });
  await assert.rejects(install("incomplete"), /Unconfirmed/);
  assert.equal(db.prepare("SELECT applying FROM replicas").get()?.applying, 0);
  assert.equal(await readFile(join(dir, "a"), "utf8"), "old");
  assert.equal(await readFile(join(dir, "source"), "utf8"), "before");
  store.attachmentDelta = async () => patch;
  await install("change");
  assert.equal((await stat(join(dir, "lib/α"))).ino, ino);
  assert.ok((await stat(join(dir, "lib/α"))).mode & 0o111);
  assert.ok((await stat(join(dir, "moved"))).mode & 0o111);
  assert.equal(await readFile(join(dir, "a"), "utf8"), "new");
  assert.equal(await readFile(join(dir, ".env"), "utf8"), "local");
  await capture("change", 2);
  assert.equal(stats.pulled, pulled + 3);
  assert.equal(stats.manifests, manifests);

  // Matching bytes under a new revision need no data transfer either.
  stats.revision++;
  store.attachmentDelta = async (from, to) => ({ from, to, root, remove: [], files: [] });
  await install("identical");
  await capture("identical", 3);
  stats.revision++;
  const remove = [...data.keys()];
  store.attachmentDelta = async (from, to) => ({
    from,
    to,
    root: "d7dadf253d095566d8b34fd5b9dd35806aee5b61ae4b279d1e7008b7877420b2",
    remove,
    files: [],
  });
  data.clear();
  await install("empty");
  assert.equal(await readFile(join(dir, ".env"), "utf8"), "local");
  await capture("empty", 4);
  assert.equal(stats.manifests, manifests);
  stats.revision++;
  put("new", Buffer.from("added"));
  store.attachmentDelta = async () => {
    throw Error("Legacy receivers must use a full manifest");
  };
  await stage().install("old", 5, (use) =>
    session((talk) =>
      use(async (header, body) => {
        if ("kind" in header && header.kind === "open") return talk({ ...header, delta: undefined }, body);
        return talk(header, body);
      }),
    ),
  );
  assert.ok(stats.manifests > manifests);
  assert.equal(await readFile(join(dir, "new"), "utf8"), "added");
});

for (const failure of ["prefetch", "write reply"]) {
  test(`a lost ${failure} drains the outstanding write and resumes without a false seal`, async (t) => {
    const { db, dir, session, stage, install, store, put, data } = await fixture(t);
    // Individually a single frame, but too large to travel together.
    put("first", Buffer.alloc(3 << 20, 1));
    put("second", Buffer.alloc(3 << 20, 2));
    const events: string[] = [];
    const { promise: release, resolve } = Promise.withResolvers<void>();
    const deadline = setTimeout(resolve, 5_000);
    t.after(() => clearTimeout(deadline));
    store.readPack = async (selection) => {
      const file = selection.requests[0].path;
      events.push("read " + file);
      if (file === "second") {
        resolve();
        if (failure === "prefetch") throw Error(failure);
      }
      return store.readFiles(selection);
    };
    await assert.rejects(
      stage().install("one", 1, (use) =>
        session((talk) =>
          use(async (header, body) => {
            if (!("kind" in header) || header.kind !== "write") return talk(header, body);
            events.push("write");
            await release;
            const answer = await talk(header, body);
            events.push("ack");
            if (failure === "write reply") throw Error(failure);
            return answer;
          }),
        ),
      ),
      new RegExp(failure),
    );
    assert.deepEqual(events, ["read first", "write", "read second", "ack"]);
    const prior = db.prepare("SELECT * FROM replicas WHERE machine='machine'").get()!;
    assert.equal(prior.applying, 1);
    assert.equal(prior.revision, null);
    assert.equal(db.prepare("SELECT * FROM staged WHERE path='one'").get(), undefined);
    events.length = 0;
    store.readPack = async (selection) => {
      events.push(...selection.requests.map((r) => r.path));
      return store.readFiles(selection);
    };
    await install("one");
    assert.deepEqual(events, ["second"]);
    for (const [path, file] of data) assert.deepEqual(await readFile(join(dir, path)), file.bytes);
  });
}

test("after a lost permanent checkout seal only the exact approved bytes can recover", async (t) => {
  const { session, install, dir, put, stats, stage } = await fixture(t, undefined, true);
  const file = join(dir, "proof.c");
  put("proof.c", Buffer.from("approved"));
  await assert.rejects(
    stage().install("first", 1, async (use) => {
      await session(use);
      throw Error("lost seal");
    }),
    /lost seal/,
  );
  const pulled = stats.pulled;
  assert.equal(await readFile(file, "utf8"), "approved");
  await writeFile(file, "unsaved");
  await assert.rejects(install("second"), /Unexpected local changes/);
  assert.equal(await readFile(file, "utf8"), "unsaved");
  await writeFile(file, "approved");
  await chmod(file, 0o700);
  await assert.rejects(install("third"), /Unexpected local changes/);
  await chmod(file, 0o600);
  const { ino } = await stat(file);
  await install("verified");
  assert.equal((await stat(file)).ino, ino);
  assert.equal(stats.pulled, pulled);
});

test("bounded checkout and capture resume from clean exits without spending failure attempts", async (t) => {
  const { db, data, stats, put, dir, install, capture } = await fixture(t, 1);
  const big = randomBytes((5 << 20) + 123);
  put("z", big);
  for (let i = 0; i < 155; i++) put("d/" + i, Buffer.from(String(i)));
  const total = Array.from(data.values()).reduce((n, f) => n + f.bytes.length, 0);
  for (const remaining of [92, 28, 1, 0]) {
    await assert.rejects(
      install("bounded"),
      (error) => error instanceof TransferPending && error.remaining === remaining,
    );
    assert.equal(db.prepare("SELECT * FROM staged").get(), undefined);
  }
  await install("bounded");
  assert.equal(stats.manifests, Math.ceil(data.size / 37));
  assert.equal(db.prepare("SELECT * FROM replica_plans").get(), undefined);
  assert.equal(stats.pulled, total);
  assert.deepEqual(await readFile(join(dir, "z")), big);
  await rm(join(dir, "d"), { recursive: true });
  big[0] ^= 1;
  await writeFile(join(dir, "z"), big);
  for (const remaining of [28, 1, 0]) {
    await assert.rejects(
      capture("bounded", 1),
      (error) => error instanceof TransferPending && error.remaining === remaining,
    );
    assert.equal(stats.revision, 1);
    assert.equal(db.prepare("SELECT remaining FROM collections").get()?.remaining, 2);
  }
  assert.equal(await capture("bounded", 1), 2);
  assert.equal(stats.pushed, big.length);
  assert.deepEqual([...data.keys()], ["z"]);
  assert.deepEqual(data.get("z")?.bytes, big);
});

test("a checkpoint trusts neither an altered index nor a plan for another revision", async (t) => {
  const { db, stats, put, dir, install, stage, session } = await fixture(t, 1);
  for (let i = 0; i < 140; i++) put(String(i), Buffer.from(String(i)));
  await assert.rejects(install("pending"), TransferPending);
  assert.equal(stats.manifests, 4);
  await writeFile(dir + ".index", JSON.stringify(["changed", sha("x"), 1, true]) + "\n");
  await assert.rejects(install("pending"), TransferPending);
  assert.equal(stats.manifests, 8);
  put("0", Buffer.from("remote edit"));
  stats.revision++;
  await assert.rejects(stage().install("pending", 1, session), PublicationConflict);
  await assert.rejects(install("new"), TransferPending);
  assert.equal(stats.manifests, 12);
  await install("new");
  assert.equal(stats.manifests, 12);
  assert.equal(await readFile(join(dir, "0"), "utf8"), "remote edit");
  assert.equal(db.prepare("SELECT count(*) AS n FROM staged").get()?.n, 1);
});

test("resumes a cold checkout and reuses verified files, a dependency cache and the local manifest", async (t) => {
  const { data, stats, dir, put, install, capture } = await fixture(t);
  const text = Buffer.from("unrelated");
  const large = randomBytes((5 << 20) + 37);
  put("lib/π.txt", text);
  put("lib/empty", Buffer.alloc(0));
  put("tools/build", Buffer.from("script"), true);
  put("π.txt", text, true);
  put("large.bin", large);
  for (let i = 0; i < 1250; i++) put("a/" + i, Buffer.from(String(i)));
  await install("first");
  assert.equal(stats.pulled, Array.from(data.values()).reduce((n, f) => n + f.bytes.length, 0) - text.length);
  assert.deepEqual(await readFile(join(dir, "large.bin")), large);
  assert.ok((await stat(join(dir, "tools/build"))).mode & 0o100);
  await mkdir(join(dir, "node_modules/.bin"), { recursive: true });
  await writeFile(join(dir, "node_modules/cache"), "cached");
  await symlink("../cache", join(dir, "node_modules/.bin/ignored"));
  await writeFile(join(dir, ".env"), "private");
  await rename(join(dir, "tools/build"), join(dir, "build"));
  await chmod(join(dir, "π.txt"), 0o600);
  await writeFile(join(dir, "lib/π.txt"), "saved");
  assert.equal(await capture("first", 1), 2);
  assert.equal(stats.pushed, 5);
  assert.equal(data.get("π.txt")?.executable, false);
  assert.ok(!data.has("tools/build") && !data.has(".env") && !data.has("node_modules/cache"));
  const before = { ...stats };
  await install("second");
  assert.equal(await readFile(join(dir, "node_modules/cache"), "utf8"), "cached");
  assert.equal(await capture("second", 2), 2);
  assert.deepEqual(stats, before);
  put("lib/π.txt", Buffer.from("cloud"));
  stats.revision++;
  await install("third");
  assert.equal(stats.pulled, before.pulled + 5);
  assert.equal(await readFile(join(dir, "lib/π.txt"), "utf8"), "cloud");
  large[6] ^= 1;
  await writeFile(join(dir, "large.bin"), large);
  assert.equal(await capture("third", 3), 4);
  assert.deepEqual(data.get("large.bin")?.bytes, large);
});

test("deep disjoint changes fit both the read and the write directory budgets", async (t) => {
  const { put, stats, install, capture, dir, data } = await fixture(t);
  const files = Array.from({ length: 11 }, (_, i) => String(i) + "/" + "d/".repeat(49) + "x");
  for (const path of files) put(path, Buffer.from(path));
  await install("new");
  assert.equal(stats.reads, 2);
  for (const path of files) await writeFile(join(dir, path), "changed");
  assert.equal(await capture("new", 1), 2);
  assert.equal(stats.stages, 3);
  for (const path of files) assert.equal(data.get(path)?.bytes.toString(), "changed");
});

test("restart resumes acknowledged pages and an unconfirmed commit retries without opening the Sprite", async (t) => {
  const { stats, dir, data, install, stage, capture, db } = await fixture(t);
  await install("first");
  for (let i = 0; i < 260; i++) await writeFile(join(dir, String(i)), "a");
  stats.lose = 2;
  await assert.rejects(capture("first", 1), /lost stage reply/);
  assert.equal(data.size, 0);
  stats.unconfirmed = true;
  await assert.rejects(capture("first", 1), /Unconfirmed publication/);
  assert.equal(stats.stages, 4);
  assert.equal(data.size, 260);
  assert.equal(blockedCapture(db), undefined);
  stats.unconfirmed = false;
  const never = async (): Promise<never> => {
    throw Error("unexpected wake");
  };
  assert.equal(await stage().capture("first", 1, "test-first", never), 2);
  assert.equal(await stage().capture("first", 1, "test-first", never), 2);
  assert.equal(stats.revision, 2);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM staged WHERE data IS NOT NULL").get()?.n, 0);
});

test("tampering with local hints cannot change the approved baseline or permit a different retry", async (t) => {
  const { stats, dir, put, install, capture, db } = await fixture(t);
  put("outside", Buffer.from("first"));
  await install("first");
  const pages = stats.manifests;
  await writeFile(dir + ".index", "not trusted");
  await writeFile(join(dir, "outside"), "second");
  stats.lose = 1;
  await assert.rejects(capture("first", 1), /lost stage reply/);
  assert.ok(stats.manifests > pages);
  await writeFile(join(dir, "outside"), "third");
  await assert.rejects(capture("first", 1), PublicationConflict);
  assert.ok(blockedCapture(db));
  assert.equal(stats.revision, 1);
});

test("symlinks, aliases, directory collisions and corrupt ranges fail without publishing", async (t) => {
  const { stats, dir, cwd, put, install, capture } = await fixture(t);
  put("x", Buffer.from("test"));
  stats.corrupt = true;
  await assert.rejects(install("first"));
  stats.corrupt = false;
  await install("next");
  const other = join(cwd, randomUUID());
  await writeFile(other, "protected");
  await symlink(other, join(dir, "link"));
  await assert.rejects(capture("next", 1));
  await rm(join(dir, "link"));
  await link(other, join(dir, "alias"));
  await assert.rejects(capture("next", 1), PublicationConflict);
  assert.equal(await readFile(other, "utf8"), "protected");
  assert.equal(stats.revision, 1);
});

test("a real directory named build stays local and cannot be overwritten by a regular file", async (t) => {
  const { dir, stats, put, install, capture } = await fixture(t);
  await install("first");
  await mkdir(join(dir, "build"));
  await writeFile(join(dir, "build", "log"), "project");
  assert.equal(await capture("first", 1), 1);
  put("build", Buffer.from("run"), true);
  stats.revision++;
  await assert.rejects(install("second"));
  assert.equal(await readFile(join(dir, "build", "log"), "utf8"), "project");
});

test("moves in both directions reuse the content of the verified selection", async (t) => {
  const { put, data, stats, install, capture, dir } = await fixture(t);
  const large = randomBytes(5 << 20);
  put("base", large, true);
  await install("a");
  await rename(join(dir, "base"), join(dir, "moved"));
  await capture("a", 1);
  assert.equal(stats.pushed, 0);
  assert.equal(data.get("moved")?.executable, true);
  data.delete("moved");
  put("lib/renamed", large, true);
  stats.revision++;
  await install("b");
  assert.equal(stats.pulled, large.length);
  assert.ok((await readFile(join(dir, "lib/renamed"))).equals(large));
});

test("a stopped upload interrupted after sending a large file reuses its durable part receipts", async (t) => {
  const { stats, dir, install, capture, data, db } = await fixture(t);
  await install("a");
  const contents = randomBytes((9 << 20) + 19);
  await writeFile(join(dir, "large"), contents);
  stats.lose = 1;
  await assert.rejects(capture("a", 1), /lost stage/);
  assert.equal(stats.pushed, contents.length);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM replica_parts").get()?.n, 1);
  assert.equal(await capture("a", 1), 2);
  assert.equal(stats.pushed, contents.length);
  assert.deepEqual(data.get("large")?.bytes, contents);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM replica_parts").get()?.n, 0);
});

test("an incomplete download resumes only verified ranges and never exposes a partial project file", async (t) => {
  for (const damage of [false, true]) {
    const { stats, dir, install, put, db } = await fixture(t);
    const body = randomBytes(9 << 20);
    put("packet", body);
    stats.interruptRead = 4 << 20;
    await assert.rejects(install("first"), /lost read/);
    await assert.rejects(readFile(join(dir, "packet")));
    assert.equal((await stat(dir + ".partial")).size, 4 << 20);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM replica_downloads").get()?.n, 1);
    if (damage) await writeFile(dir + ".partial", Buffer.alloc(4 << 20));
    await install("second");
    assert.equal(stats.pulled, body.length + (damage ? 4 << 20 : 0));
    assert.ok((await readFile(join(dir, "packet"))).equals(body));
    await assert.rejects(stat(dir + ".partial"));
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM replica_downloads").get()?.n, 0);
  }
});
