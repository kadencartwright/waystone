import { makeSql, sqlHttpTransport } from "@alchemy.run/cloudflare/Basin/Sql";
import type { AtomicDatabase } from "@alchemy.run/cloudflare/D1/AppendOutbox";
import { packed } from "@alchemy.run/cloudflare/Pipelines/Batch";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as S from "effect/Schema";
import { rollingSeconds, schemas } from "../Contracts.ts";
import type { Lake } from "./ProductCoordinator.ts";

interface Prepared {
  bind(...args: unknown[]): Prepared;
}
interface D1 {
  prepare(sql: string): Prepared;
  batch(statements: Prepared[]): Promise<{ results: Record<string, unknown>[] }[]>;
}
export interface Environment {
  PRODUCT_DB: { withSession(mode: "first-primary"): D1 };
  PRODUCT_PASSWORD: string;
  MODE: "repairSweep" | "preArmedPermit";
  LOCAL_LAKE?: D1;
  events_v1: { send(rows: unknown[]): Promise<void> };
  changes_v1: { send(rows: unknown[]): Promise<void> };
  ACCOUNT: string;
  BUCKET: string;
  WAREHOUSE: string;
  SQL_TOKEN: string;
  ASSETS: { fetch(request: Request): Promise<Response> };
}
export const primary = (env: Pick<Environment, "PRODUCT_DB">): AtomicDatabase => ({
  async batch(statements) {
    const session = env.PRODUCT_DB.withSession("first-primary");
    const replies = await session.batch(
      statements.map(({ sql, args }) =>
        args.length ? session.prepare(sql).bind(...args) : session.prepare(sql),
      ),
    );
    return replies.map((r) => r.results);
  },
});
/** Dev receives only an isolated D1 SQLite lake. No production bindings or tokens are requested. */
export function bindings(
  env: Pick<
    Environment,
    "LOCAL_LAKE" | "ACCOUNT" | "BUCKET" | "WAREHOUSE" | "SQL_TOKEN" | "events_v1" | "changes_v1"
  >,
  transport?: Parameters<typeof makeSql>[1],
): Lake {
  const local = env.LOCAL_LAKE;
  if (!local && (!env.ACCOUNT || !env.BUCKET || !env.WAREHOUSE || !env.SQL_TOKEN))
    throw new Error("Missing lake binding");
  const sql = local
    ? makeSql({ accountId: "dev", bucketName: "dev", name: "dev" }, async (_, query) => {
        const isolated = query.replace(/'(?:''|[^'])*'|"?product"?\./g, (token) =>
          token.startsWith("'") ? token : "",
        );
        const [result] = await local.batch([local.prepare(isolated)]);
        return Response.json({ success: true, result: { rows: result.results } });
      })
    : makeSql(
        { accountId: env.ACCOUNT, bucketName: env.BUCKET, name: env.WAREHOUSE },
        transport ?? sqlHttpTransport(Redacted.make(env.SQL_TOKEN)),
      );
  return {
    sql,
    visibilityDelayMs: local ? 0 : (rollingSeconds + 30) * 1000,
    async send(table, rows) {
      const encode = S.encodeUnknownOption(schemas[table]);
      const values = rows.map((row) => Option.getOrThrow(encode(row)));
      if (local) {
        const cols = Object.keys(schemas[table].fields);
        const stmt = local.prepare(
          `INSERT INTO ${table}(${cols.join(",")}) VALUES(${cols.map(() => "?").join(",")})`,
        );
        await local.batch(
          values.map((row) =>
            stmt.bind(
              ...cols.map((c) => {
                const v = (row as Record<string, unknown>)[c];
                return typeof v === "boolean" ? Number(v) : v;
              }),
            ),
          ),
        );
        return;
      }
      for (const batch of packed(values)) await env[table].send(batch);
    },
  };
}
