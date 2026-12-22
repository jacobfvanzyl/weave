// One shared physical machine. Setup, work and return each hold a durable
// claim. Only wake and last-user stop are serialized. Command I/O, capture
// and unrelated checkouts never run inside this critical section.
import type { Database } from "../database.ts";
import type { AssignedMachine } from "./assigned.ts";
type Lifecycle = {
  assignedCold(machine: AssignedMachine): Promise<unknown>;
  cold(machine: AssignedMachine): Promise<void>;
  ready(machine: AssignedMachine, start: boolean): Promise<void>;
};

export class SpriteUsers {
  readonly #db: Database;
  readonly #api: Lifecycle;
  readonly #machine: AssignedMachine;
  #tail = Promise.resolve();
  constructor(db: Database, api: Lifecycle, machine: AssignedMachine) {
    if (!machine.reusable) throw Error("Not reusable");
    this.#db = db;
    this.#api = api;
    this.#machine = machine;
    db.exec(`CREATE TABLE IF NOT EXISTS sprite_users(
      owner TEXT PRIMARY KEY, machine TEXT NOT NULL, stopping INTEGER NOT NULL DEFAULT 0)`);
    if (db.prepare("SELECT 1 FROM sprite_users WHERE machine<>?").get(machine.id))
      throw Error("Another machine is active");
  }
  #serial<T>(fn: () => Promise<T>) {
    const result = this.#tail.then(fn);
    this.#tail = result.then(
      () => {},
      () => {},
    );
    return result;
  }
  busy() {
    return !!this.#db.prepare("SELECT 1 FROM sprite_users").get();
  }
  enter(owner: string) {
    return this.#serial(async () => {
      const prior = this.#db.prepare("SELECT owner FROM sprite_users WHERE stopping=1").get();
      if (prior) {
        // A failed cleanup can require a second helper. Reconcile the
        // previous stop first, and only on behalf of that same owner.
        if (prior.owner !== owner || this.#db.prepare("SELECT 1 FROM sprite_users WHERE owner<>?").get(owner))
          throw Error("Stop pending");
        await this.#api.cold(this.#machine);
        this.forgetStopped(owner);
      }
      // Never adopt a running Sprite discovered outside this authority.
      if (!this.busy()) await this.#api.assignedCold(this.#machine);
      this.#db
        .prepare("INSERT OR IGNORE INTO sprite_users(owner,machine) VALUES(?,?)")
        .run(owner, this.#machine.id);
      await this.#api.ready(this.#machine, true);
    });
  }
  leave(owner: string) {
    return this.#serial(async () => {
      if (!this.#db.prepare("SELECT 1 FROM sprite_users WHERE owner=?").get(owner)) return;
      if (!this.#db.prepare("SELECT 1 FROM sprite_users WHERE owner<>?").get(owner)) {
        // Lost stop replies may only retry this same release, never race a
        // fresh start. A Worker restart reloads the stopping flag.
        this.#db.prepare("UPDATE sprite_users SET stopping=1 WHERE owner=?").run(owner);
        await this.#api.cold(this.#machine);
      }
      this.forgetStopped(owner);
    });
  }
  // Only after a confirmed stop or an atomic owner recovery transaction.
  forgetStopped(owner: string) {
    this.#db.prepare("DELETE FROM sprite_users WHERE owner=?").run(owner);
  }
}
