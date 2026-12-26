import * as Domain from "@alchemy.run/domain";
import { Effect, Layer, Schema as S } from "effect";
import * as HttpRouter from "effect/http/HttpRouter";
import {
  AnalyticsMcp,
  checkToolSchemaDrift,
} from "@waystone/alchemy-product/Mcp";
const reply = S.Array(S.Struct({ label: S.String, value: S.Int }));
class ConversionFunnel extends Domain.Query("ConversionFunnel", {
  input: {},
  success: reply,
}) {}
class Reports extends Domain.Model("Reports", {
  aggregates: [],
  queries: [ConversionFunnel],
}) {}
class CadenceApi extends Domain.Api("CadenceApi", {
  model: Reports,
  commands: [],
  views: [],
  streams: [],
  queries: ["ConversionFunnel"],
}) {}
export function hosted(points: typeof reply.Type) {
  const columns = ["label", "value"];
  checkToolSchemaDrift(reply, columns);
  const server = AnalyticsMcp.serve(
    CadenceApi,
    { ConversionFunnel: columns },
    "/_product/mcp",
  );
  return HttpRouter.toWebHandler(
    server.http.pipe(
      Layer.provide(
        Reports.layer(
          ConversionFunnel.toLayer(
            Effect.succeed(() => Effect.succeed(points)),
          ),
        ).pipe(Layer.provide(Domain.InMemory)),
      ),
    ),
    { disableLogger: true },
  );
}
