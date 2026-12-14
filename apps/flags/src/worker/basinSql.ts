import { localWarehouse } from "./localTargets.js"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import type { Row } from "@waystone/core/studio"
import { logBasinUsage } from "./basinUsage.js"
import { object } from "@waystone/core/studioSql"
import { readWarehouseText, WarehouseReadError } from "./warehouseRead.js"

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
export const basinLayer = (binding?: Fetcher) =>
  Layer.succeed(BasinSql, {
    query: Effect.fn("BasinSql.query")(function* (connection, sql, options) {
      const { warehouse, token } = connection
      if (!binding && warehouse === localWarehouse)
        return yield* new WarehouseReadError({ reason: "transport" })
      const [account, ...bucket] = warehouse.split("_")
      const url = new URL(
        `https://api.sql.cloudflarestorage.com/api/v1/accounts/${account}/basin-sql/query/${bucket.join("_")}`,
      )
      const text = yield* readWarehouseText(
        url,
        {
          method: "POST",
          headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
          body: JSON.stringify({ warehouse, query: sql }),
        },
        { bytes: 4 * 1024 * 1024 },
        { binding, retry: options?.retry },
      ).pipe(
        Effect.timeoutOrElse({
          duration: "25 seconds",
          orElse: () => Effect.fail(new WarehouseReadError({ reason: "timeout" })),
        }),
      )
      const payload = yield* Effect.try({
        try: (): unknown => JSON.parse(text),
        catch: () => new WarehouseReadError({ reason: "decode" }),
      })
      if (connection.logUsage) logBasinUsage(payload)
      if (
        !object(payload) ||
        payload.success !== true ||
        !object(payload.result) ||
        !Array.isArray(payload.result.rows) ||
        !payload.result.rows.every(object) ||
        payload.result.truncated === true
      )
        return yield* Effect.fail(new WarehouseReadError({ reason: "incomplete" }))
      return payload.result.rows as Row[]
    }),
  })
