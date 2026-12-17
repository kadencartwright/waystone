import type { DatabaseSync } from "node:sqlite";

// Run the unmodified SQL against real journal output. SQLite stands in for
// the query engine and an attached in-memory database supplies the namespace.
export function table(
  db: DatabaseSync,
  name: string,
  fields: Record<string, string>,
) {
  const cols = Object.entries(fields).map(
    ([key, type]) =>
      `${key} ${type === "string" ? "TEXT" : type === "float64" ? "REAL" : "INTEGER"} NOT NULL`,
  );
  // Cloudflare adds the arrival time to every row it stores, so two deliveries
  // of one row are never identical.
  db.exec(
    `CREATE TABLE waymark.${name} (${cols.join(",")}, __ingest_ts INTEGER NOT NULL) STRICT`,
  );
  // Basin compares arrival times as timestamps. Here they are numbers.
  db.function("to_timestamp_millis", (ms) => ms);
  let arrived = 0;
  const insert = db.prepare(
    `INSERT INTO waymark.${name} VALUES (${cols.map(() => "?").join(",")}, ?)`,
  );
  return (row: Record<string, string | boolean | number>, at = ++arrived) => {
    insert.run(
      ...Object.keys(fields).map((key) => {
        const value = row[key];
        return typeof value === "boolean" ? Number(value) : value;
      }),
      at,
    );
  };
}
