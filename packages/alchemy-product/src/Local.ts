import { Database } from "bun:sqlite";
import type { AtomicDatabase } from "@alchemy.run/cloudflare/D1/AppendOutbox";
import { migrations } from "./Cloudflare/Schema.ts";

/** Executes the same prepared statements and rollback boundaries as D1.batch. */
export function localDatabase(path = ":memory:", setup: readonly string[] = migrations) {
  const db = new Database(path);
  for (const sql of setup) db.exec(sql);
  let writes = 0;
  const batch: AtomicDatabase["batch"] = async (statements) => {
    const before = db.query("SELECT total_changes()").values()[0][0] as number;
    const result = db.transaction(() =>
      statements.map(({ sql, args }) =>
        db.query<Record<string, unknown>, typeof args>(sql).all(...args),
      ),
    )();
    writes += (db.query("SELECT total_changes()").values()[0][0] as number) - before;
    return result;
  };
  return {
    batch,
    get writes() {
      return writes;
    },
    close: () => db.close(),
  };
}
