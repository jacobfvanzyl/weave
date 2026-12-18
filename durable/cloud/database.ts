import type { Database } from "../compute/database.ts";

// SQLite in the pool object holds the same placement, execution and Process
// records as Node. A blob returned from workerd is an ArrayBuffer.
export function database(storage: DurableObjectStorage): Database {
  const { sql } = storage;
  return {
    exec: (q) => void sql.exec(q),
    transactionSync: (f) => storage.transactionSync(f),
    prepare(q) {
      function all(...args: Array<string | number | Uint8Array | null>) {
        return sql
          .exec(q, ...args)
          .toArray()
          .map((row) => {
            for (const [key, value] of Object.entries(row)) {
              if (value instanceof ArrayBuffer) (row as Record<string, unknown>)[key] = new Uint8Array(value);
            }
            return row;
          });
      }
      return {
        get: (...args) => all(...args)[0],
        all,
        iterate: all,
        run(...args) {
          const cursor = sql.exec(q, ...args);
          cursor.toArray();
          // rowsWritten counts index writes too. The claim checks depend on
          // the count of directly modified records, as on Node.
          return { changes: Number(sql.exec("SELECT changes() AS n").one().n) };
        },
      };
    },
  };
}
