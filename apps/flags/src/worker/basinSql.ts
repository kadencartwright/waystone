import { productSql } from "./productSql.js"
import { localWarehouse } from "./localTargets.js"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import type { Row } from "@waystone/core/studio"
import { logBasinUsage } from "./basinUsage.js"
import { makeSql } from "@alchemy.run/cloudflare/Basin/Sql"
import { warehouseResponse, WarehouseReadError } from "./warehouseRead.js"

type Connection = { warehouse: string; token: string; logUsage?: boolean }

export class BasinSql extends Context.Service<
  BasinSql,
  {
    readonly query: (
      connection: Connection,
      sql: string,
      options?: { retry?: boolean },
    ) => Effect.Effect<Row[], WarehouseReadError>
  }
>()("@waystone/warehouse/BasinSql") {}

// Local development supplies a service binding. All callers still send the
// production request and consume the same bounded, complete Basin response.
export const basinLayer = (binding?: Fetcher, productWarehouse?: string) =>
  Layer.succeed(BasinSql, {
    query: Effect.fn("BasinSql.query")(function* (connection, sql, options) {
      const { warehouse, token } = connection
      if (!binding && warehouse === localWarehouse)
        return yield* new WarehouseReadError({ reason: "transport" })
      const [account, ...bucket] = warehouse.split("_")
      const url = new URL(
        `https://api.sql.cloudflarestorage.com/api/v1/accounts/${account}/basin-sql/query/${bucket.join("_")}`,
      )
      let failure: WarehouseReadError | undefined
      const client = makeSql(
        { accountId: account, bucketName: bucket.join("_"), name: warehouse },
        (_, query, signal) =>
          Effect.runPromise(
            warehouseResponse(
              url,
              {
                method: "POST",
                headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
                body: JSON.stringify({ warehouse, query }),
              },
              { binding, retry: options?.retry },
            ).pipe(
              Effect.tapError((error) =>
                Effect.sync(() => {
                  failure = error
                }),
              ),
            ),
            { signal },
          ),
      )
      const result = yield* client
        .queryBounded(warehouse === productWarehouse ? productSql(sql) : sql, {
          maxRows: 10000,
          onUsage: connection.logUsage ? logBasinUsage : undefined,
        })
        .pipe(
          Effect.mapError(
            ({ reason }) =>
              failure ??
              new WarehouseReadError({
                reason:
                  reason === "overflow"
                    ? "oversized"
                    : reason === "bounds" || reason === "decode"
                      ? "incomplete"
                      : reason,
              }),
          ),
        )
      return result.rows as Row[]
    }),
  })
