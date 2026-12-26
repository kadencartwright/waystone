import * as CF from "@alchemy.run/cloudflare";
import * as DomainCloudflare from "@alchemy.run/domain/Cloudflare";
import { AlchemyContext } from "alchemy/AlchemyContext";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { channels } from "./Channels.ts";

type ProviderLayers =
  ReturnType<typeof CF.providers> | ReturnType<typeof DomainCloudflare.providers>;
export const providers = (): Layer.Layer<
  Layer.Success<ProviderLayers>,
  Layer.Error<ProviderLayers>,
  Layer.Services<ProviderLayers>
> => Layer.mergeAll(CF.providers(), DomainCloudflare.providers());
/** Build browser entry points outside the Worker graph. */
export async function assets(directory: string) {
  const build = await Bun.build({
    entrypoints: [
      new URL("../Console/EventExplorer.ts", import.meta.url).pathname,
      new URL("../Charts/index.ts", import.meta.url).pathname,
      new URL("../browser-snippet.ts", import.meta.url).pathname,
    ],
    target: "browser",
    minify: true,
    format: "esm",
    plugins: [
      {
        name: "browser-boundary",
        setup(build) {
          build.onResolve({ filter: /.*/ }, (args) => {
            if (args.importer.endsWith("/Charts/index.ts"))
              throw Error("Charts must be dependency-free: " + args.path);
            return undefined;
          });
          build.onResolve(
            { filter: /^(@alchemy\.run\/cloudflare|node:|bun:|.*sql-parser)/ },
            (args) => {
              throw new Error("Server dependency in browser bundle: " + args.path);
            },
          );
        },
      },
    ],
  });
  if (!build.success) throw new AggregateError(build.logs);
  for (const file of build.outputs) {
    const snippet = file.path.endsWith("browser-snippet.js");
    if (snippet && Bun.gzipSync(new Uint8Array(await file.arrayBuffer())).length >= 3072)
      throw new Error("Browser SDK exceeds 3 KiB");
    await Bun.write(
      directory +
        "/_product/" +
        (snippet ? "waymark.js" : file.path.endsWith("index.js") ? "charts.js" : "explorer.js"),
      file,
    );
  }
  return { directory, runWorkerFirst: true };
}
export const stackProps = (
  main: string,
  options: { limits?: CF.Basin.RouteCounts; mode?: "repairSweep" | "preArmedPermit" } = {},
) =>
  Effect.gen(function* () {
    const { dev } = yield* AlchemyContext;
    const mode = options.mode ?? "repairSweep";
    const built = yield* Effect.promise(() => assets(".alchemy/product-assets"));
    const db = yield* CF.D1.Database("ProductDB", {
      readReplication: { mode: "auto" },
      migrations: new URL("../../migrations", import.meta.url).pathname,
    });
    const base = { main, assets: built, crons: mode === "repairSweep" ? ["0 * * * *"] : [] };
    const session = yield* Config.Redacted("PRODUCT_PASSWORD");
    if (dev) {
      const local = yield* CF.D1.Database("LocalLake", {
        migrations: new URL("../../local-migrations", import.meta.url).pathname,
      });
      return {
        ...base,
        dev: { host: "127.0.0.1" },
        env: { PRODUCT_DB: db, LOCAL_LAKE: local, MODE: mode, PRODUCT_PASSWORD: session },
      };
    }
    yield* CF.Basin.quotaPreflight(
      { streams: 2, sinks: 2, pipelines: 2 },
      options.limits ?? { streams: 20, sinks: 20, pipelines: 20 },
    ).pipe(Effect.provide(CF.CloudflareApiLive()), Effect.orDie);
    const token = yield* Config.Redacted("BASIN_CATALOG_TOKEN");
    const sql = yield* Config.Redacted("BASIN_SQL_TOKEN");
    const bucket = yield* CF.R2.Bucket("ProductLake", {});
    const catalog = yield* CF.Basin.Catalog("ProductCatalog", {
      bucket,
      token,
      compaction: { state: "enabled" },
      snapshotExpiration: { state: "enabled" },
    });
    const { events, changes } = yield* channels(catalog, token);
    return {
      ...base,
      env: {
        PRODUCT_DB: db,
        MODE: mode,
        PRODUCT_PASSWORD: session,
        PRODUCT_ROUTES: CF.Basin.Router(events, changes),
        ACCOUNT: catalog.accountId,
        BUCKET: catalog.bucketName,
        WAREHOUSE: catalog.name,
        SQL_TOKEN: sql,
        events_v1: events.stream,
        changes_v1: changes.stream,
      },
    };
  });
