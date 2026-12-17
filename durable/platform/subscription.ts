import { DatabaseSync } from "node:sqlite";
import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import type { Credential, CredentialStore } from "@earendil-works/pi-ai";
import type { Grant } from "../native/types.ts";

const id = "openai-codex";
const unavailable = () => new Error("Weave subscription unavailable. Sign in on the Pi service computer.");
// One dedicated OAuth credential, never the user's CLI profile. Pi owns
// refresh and token rotation. SQLite serializes it with a separate login
// process. Only this private database can be locked across provider I/O.
export function privateLogin(path: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const check = (file: string, directory: boolean) => {
    const meta = lstatSync(file);
    if (
      meta.uid !== process.getuid?.() ||
      meta.mode & 0o077 ||
      (directory ? !meta.isDirectory() : !meta.isFile() || meta.nlink !== 1)
    )
      throw Error("Expected private sign-in storage");
  };
  check(path, true);
  const file = join(path, "subscription.sqlite");
  try {
    check(file, false);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const db = new DatabaseSync(file);
  chmodSync(file, 0o600);
  db.exec(`PRAGMA synchronous=FULL; PRAGMA secure_delete=ON; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS login(id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL)`);
  let pending = Promise.resolve();
  function stored(): Credential | undefined {
    const row = db.prepare("SELECT value FROM login WHERE id=1").get();
    if (!row) return;
    const value = JSON.parse(String(row.value));
    if (value.type !== "oauth" || !value.access || !value.refresh || !Number.isFinite(value.expires))
      throw unavailable();
    return value;
  }
  const configured = () => !!db.prepare("SELECT 1 FROM login WHERE id=1").get();
  function serialize<T>(action: () => Promise<T>) {
    const result = pending.then(action);
    pending = result.then(
      () => {},
      () => {},
    );
    return result;
  }
  const credentials: CredentialStore = {
    read(provider) {
      return serialize(async () => (provider === id ? stored() : undefined));
    },
    list() {
      return serialize(async () => (configured() ? [{ providerId: id, type: "oauth" as const }] : []));
    },
    modify(provider, fn, options) {
      return serialize(async () => {
        if (provider !== id) throw unavailable();
        options?.signal?.throwIfAborted();
        db.exec("BEGIN IMMEDIATE");
        try {
          options?.signal?.throwIfAborted();
          const current = stored();
          const next = await fn(current);
          if (next) {
            if (next.type !== "oauth" || !next.access || !next.refresh || !Number.isFinite(next.expires))
              throw unavailable();
            db.prepare("INSERT OR REPLACE INTO login VALUES(1,?)").run(JSON.stringify(next));
          }
          db.exec("COMMIT");
          return next ?? current;
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      });
    },
    delete(provider) {
      return serialize(async () => {
        if (provider !== id) throw unavailable();
        db.exec("DELETE FROM login");
      });
    },
  };
  return {
    credentials,
    configured,
    async close() {
      await pending;
      db.close();
    },
  };
}

export function subscription(credentials: CredentialStore, provider = openaiCodexProvider()) {
  const models = createModels({
    credentials,
    authContext: { env: async () => undefined, fileExists: async () => false },
  });
  models.setProvider(provider);
  return {
    async login(show: (url: string, code: string) => void, signal = AbortSignal.timeout(15 * 60 * 1000)) {
      await models.login(id, "oauth", {
        signal,
        async prompt(prompt) {
          if (prompt.type === "select" && prompt.options.some((opt) => opt.id === "device_code"))
            return "device_code";
          throw unavailable();
        },
        notify(event) {
          if (event.type === "device_code") {
            if (
              event.verificationUri !== "https://auth.openai.com/codex/device" ||
              !/^[0-9A-Za-z-]{4,32}$/.test(event.userCode)
            )
              throw unavailable();
            show(event.verificationUri, event.userCode);
          }
        },
      });
    },
    grant(): Grant {
      return {
        provider,
        subscription: credentials,
        settings: {
          model: { provider: id, modelId: "gpt-6.3-astra" },
          thinkingLevel: "medium",
          billing: "subscription",
          data: "send-to-provider",
          requests: 24,
          tokens: 98304,
        },
      };
    },
  };
}
