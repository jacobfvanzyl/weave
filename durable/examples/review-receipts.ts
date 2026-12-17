// For an editor with a local Node backend. Use a separate private directory
// for each registered instance, outside any Working Tree shared with Pi.
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ReceiptStore } from "../ag-ui/sdk.ts";

export function editorReceipts(path: string): ReceiptStore & { close(): void } {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const meta = statSync(path);
  if (meta.mode & 0o077 || meta.uid !== process.getuid?.()) throw Error("Use a private editor directory");
  const db = new DatabaseSync(join(path, "editor.sqlite"));
  db.exec("PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS receipts(call TEXT PRIMARY KEY, result TEXT)");
  return {
    async begin(call) {
      return db.prepare("INSERT OR IGNORE INTO receipts(call) VALUES(?)").run(call).changes === 1;
    },
    async load(call) {
      const saved = db.prepare("SELECT result FROM receipts WHERE call=?").get(call);
      return saved?.result ? JSON.parse(String(saved.result)) : undefined;
    },
    async save(call, receipt) {
      if (
        db
          .prepare("UPDATE receipts SET result=? WHERE call=? AND result IS NULL")
          .run(JSON.stringify(receipt), call).changes !== 1
      )
        throw Error("Missing or already settled local claim");
    },
    close: () => db.close(),
  };
}
