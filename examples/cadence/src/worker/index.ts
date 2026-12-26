import { createRuntime } from "./runtime.ts";
const runtime = await createRuntime();
export const worker = { fetch: runtime.fetch };
if (import.meta.main) {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: Number(process.env.PORT ?? 8787),
    fetch: runtime.fetch,
  });
  console.log("Cadence listening on " + server.url);
}
