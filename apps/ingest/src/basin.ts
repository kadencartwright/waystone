// Read-only access to the tables in Iceberg, for the hourly fold and erasure.
// Nothing on the capture path queries them.
type Row = Record<string, unknown>;
// Basin SQL takes one statement as text and returns objects keyed by column.
export type Query = (sql: string) => Promise<Row[]>;

// Without an explicit LIMIT a query silently stops at 500 rows.
export const MAX_ROWS = 10_000;

export interface SqlEnv {
  // The catalog's warehouse name: account ID, underscore, bucket.
  WAREHOUSE?: string;
  BASIN_SQL_TOKEN?: string;
  // Local development answers the same request from a service binding.
  BASIN_SQL?: { fetch(request: Request): Promise<Response> };
}

export function basin(env: SqlEnv): Query | undefined {
  const { WAREHOUSE: warehouse, BASIN_SQL_TOKEN: token, BASIN_SQL } = env;
  if (!warehouse || !token) return;
  const [account, ...bucket] = warehouse.split("_");
  const url = `https://api.sql.cloudflarestorage.com/api/v1/accounts/${account}/basin-sql/query/${bucket.join("_")}`;
  return async (query) => {
    const request = new Request(url, {
      method: "POST",
      headers: {
        authorization: "Bearer " + token,
        "content-type": "application/json",
      },
      body: JSON.stringify({ warehouse, query }),
      signal: AbortSignal.timeout(60_000),
    });
    const response = await (BASIN_SQL
      ? BASIN_SQL.fetch(request)
      : fetch(request));
    if (!response.ok) {
      // The body can quote the statement, and the statement holds IDs.
      await response.body?.cancel();
      throw new Error("Basin SQL returned " + response.status);
    }
    const payload = (await response.json()) as {
      success?: boolean;
      result?: { rows?: Row[]; truncated?: boolean };
    };
    const rows = payload.result?.rows;
    if (!payload.success || !Array.isArray(rows) || payload.result?.truncated)
      throw new Error("Basin SQL returned an incomplete result");
    return rows;
  };
}
