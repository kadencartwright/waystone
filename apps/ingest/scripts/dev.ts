import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { resolve } from "node:path";
import { demo } from "../tests/local.ts";

// Local workerd only. No Alchemy provider evaluation or account bindings.
const bundle = await build({
  entryPoints: ["src/worker.ts"],
  bundle: true,
  format: "esm",
  external: ["cloudflare:*"],
  write: false,
  target: "es2022",
  minify: true,
});
const mf = new Miniflare({
  host: "127.0.0.1",
  port: Number(process.env.PORT ?? 8787),
  cf: false,
  resourcePersistencePath: resolve(".local/dev"),
  workers: [
    {
      config: {
        name: "waymark-dev",
        compatibilityDate: "2026-11-01",
        manifest: {
          mainModule: "worker.mjs",
          modulesRoot: resolve("."),
          modules: {
            "worker.mjs": { type: "esm", contents: bundle.outputFiles[0].text },
          },
        },
        assets: { directory: resolve("public"), hasUserWorker: true },
        exports: { Journal: { type: "durable-object", storage: "sqlite" } },
        env: {
          PROJECTS: { type: "text", value: JSON.stringify([demo]) },
          JOURNALS: {
            type: "durable-object",
            worker: "waymark-dev",
            exportName: "Journal",
          },
          EVENTS: { type: "pipeline", streamId: "events" },
          IDENTITIES: { type: "pipeline", streamId: "identities" },
          FACTS: { type: "pipeline", streamId: "facts" },
        },
      },
    },
  ],
});
console.log("Waymark development collector", (await mf.ready).href);
console.log(
  "Synthetic data only. Miniflare simulates Basin and may log complete rows.",
);
console.log("Use the local project key", demo.key);
for (const signal of ["SIGTERM", "SIGINT"])
  process.once(signal, async () => {
    await mf.dispose();
  });
