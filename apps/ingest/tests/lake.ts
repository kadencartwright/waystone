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
  db.exec(`CREATE TABLE waymark.${name} (${cols.join(",")}) STRICT`);
  const insert = db.prepare(
    `INSERT INTO waymark.${name} VALUES (${cols.map(() => "?").join(",")})`,
  );
  return (row: Record<string, string | boolean | number>) => {
    insert.run(
      ...Object.keys(fields).map((key) => {
        const value = row[key];
        return typeof value === "boolean" ? Number(value) : value;
      }),
    );
  };
}
