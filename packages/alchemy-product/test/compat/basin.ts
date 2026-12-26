// Read-only access to the tables in Iceberg, for the hourly fold and erasure.
// Nothing on the capture path queries them.
type Row = Record<string, unknown>;
// Basin SQL takes one statement as text and returns objects keyed by column.
export type Query = (sql: string) => Promise<Row[]>;

// Without an explicit LIMIT a query silently stops at 500 rows.
export const MAX_ROWS = 10_000;
