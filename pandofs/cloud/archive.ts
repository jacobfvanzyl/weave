// There is exactly one alarm on a Tree. PandoFS arms it in the SQLite
// transaction that accepts the bytes. No R2 I/O runs inside that transaction
// or behind the foreground publication queue.
import { TreeError } from "@pandofs/contracts/sdk";
import type { PrivateBase, PrivateBucket } from "@pandofs/contracts/private";
import { openPrivateWriteback, type PrivateWriteback } from "@pandofs/contracts/private/writeback";
import { same } from "../../durable/cloud/replica/store.ts";

type Clock = { failures: number; nextAt: number; error: string | null };
const fresh = (): Clock => ({ failures: 0, nextAt: 0, error: null });
const backoff = "archive-clock";
const markerDelay = 1100;

async function schedule(storage: DurableObjectStorage, at: number) {
  const alarm = await storage.getAlarm();
  if (alarm === null || alarm > at) await storage.setAlarm(at);
}

export class TreeArchive {
  private draining = false;
  private clock = fresh();
  private storage: DurableObjectStorage;
  readonly tree: string;
  readonly hot: PrivateWriteback;

  private constructor(storage: DurableObjectStorage, tree: string, hot: PrivateWriteback) {
    this.tree = tree;
    this.hot = hot;
    this.storage = storage;
  }

  static async open(
    storage: DurableObjectStorage,
    archive: PrivateBucket,
    tree: string,
    expected?: PrivateBase,
  ) {
    let queue: TreeArchive | undefined;
    const hot = await openPrivateWriteback({
      storage,
      archive,
      tree,
      expected,
      // A watchdog from the previous flush can be up to a minute away.
      // Bring it forward for a fresh edit but respect a live failure backoff.
      arm: () => schedule(storage, Math.max(Date.now() + 1000, queue?.clock.nextAt ?? 0)),
    });
    queue = new TreeArchive(storage, tree, hot);
    queue.clock = (await storage.get<Clock>(backoff)) ?? fresh();
    if (hot.status().pendingObjects) await schedule(storage, Math.max(Date.now() + 1000, queue.clock.nextAt));
    return queue;
  }

  status() {
    const { head, archived, pendingBytes, pendingObjects } = this.hot.status();
    return {
      tree: this.tree,
      head,
      archived,
      pendingBytes,
      pendingObjects,
      nextAt: this.clock.nextAt,
      error: this.clock.error,
    };
  }

  // Capture one exact target on the caller. Without a target, also drain
  // private staging, which must survive an export or writer replacement.
  async step(through?: PrivateBase) {
    const before = this.hot.status();
    if (this.draining || (before.pendingObjects && this.clock.nextAt > Date.now())) {
      if (before.pendingObjects) await schedule(this.storage, Math.max(this.clock.nextAt, Date.now() + 1000));
      return { ...this.status(), complete: false };
    }
    this.draining = true;
    try {
      const r = await this.hot.flush({ through, maxObjects: 32, maxBytes: 16 << 20 });
      const advanced = r.archived?.revisionId !== before.archived?.revisionId;
      // Genesis reserves the marker once before creating the first revision.
      const reserved = !before.archived && !r.archived && before.pendingObjects > 0;
      const nextAt = advanced || reserved ? Date.now() + markerDelay : 0;
      if (this.clock.failures || this.clock.nextAt !== nextAt) {
        this.clock = { ...fresh(), nextAt };
        await this.storage.put(backoff, this.clock);
      }
      return { ...this.status(), complete: r.complete && (!!through || !this.hot.status().pendingObjects) };
    } catch (e) {
      const error = e instanceof TreeError ? e.code : "unavailable";
      // A target may be from another history. Reject this request without
      // penalizing the live queue. Its next untargeted alarm still checks
      // the actual R2 reference and records any archive conflict.
      if (through && error === "conflict") return { ...this.status(), complete: false, error };
      const failures = Math.min(this.clock.failures + 1, 10);
      const delay = Math.min(300_000, 1000 * 2 ** failures);
      this.clock = { failures, nextAt: Date.now() + delay, error };
      await this.storage.put(backoff, this.clock);
      return { ...this.status(), complete: false };
    } finally {
      this.draining = false;
      if (this.hot.status().pendingObjects)
        await schedule(this.storage, Math.max(this.clock.nextAt, Date.now() + 100));
    }
  }

  async alarm() {
    if (!this.hot.status().pendingObjects) return;
    // A watchdog survives termination before the next checkpoint. Never
    // delete a wakeup which a concurrent writer may have just scheduled.
    await schedule(this.storage, Date.now() + 60_000);
    await this.step();
  }

  // Check the actual remote marker, including after a restore or lost
  // acknowledgement, before exposing the first or last page of an export.
  async ready() {
    const state = await this.step();
    if (!state.complete || !state.head || !state.archived || !same(state.archived, state.head))
      throw Error("Archive not caught up");
    return state.head;
  }
}
