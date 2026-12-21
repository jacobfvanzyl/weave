// Only the synchronous SQLite surface shared by the Process service, lease
// ledger and provider receipts. Node's DatabaseSync implements it directly.
type Cell = string | number | Uint8Array | null;
type Row = Record<string, unknown>;
export type Database = {
  exec(sql: string): void;
  prepare(sql: string): {
    get(...args: Cell[]): Row | undefined;
    all(...args: Cell[]): Row[];
    iterate(...args: Cell[]): Iterable<Row>;
    run(...args: Cell[]): { changes: number | bigint };
  };
  // Durable Objects only permit transactions through their storage API.
  transactionSync?<T>(work: () => T): T;
};
