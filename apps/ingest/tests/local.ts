import { build } from "esbuild";
import {
  Miniflare,
  convertV4MiniflareOptions,
  Response as LocalResponse,
} from "miniflare";
import type { Delivery, FactRow } from "@waystone/protocol/contract";
import type { Project } from "../src/config.ts";

export const demo = {
  id: "demo",
  key: "demo-write-key",
  adminKey: "local-only-admin-key-".repeat(2),
};
export const signed = {
  id: "signed",
  key: "signed-write-key",
  adminKey: "local-only-hmac-key-".repeat(2),
  requireSignedIdentity: true,
};
export async function local(
  projects: Project[] = [demo, signed],
  persist?: string,
) {
  const bundle = await build({
    entryPoints: ["tests/fixtures/worker.ts"],
    bundle: true,
    format: "esm",
    external: ["cloudflare:*"],
    write: false,
    target: "es2022",
    minify: true,
  });
  const sink: Delivery & {
    facts: FactRow[];
    offline: boolean;
    attempts: number;
  } = {
    events: [],
    identities: [],
    facts: [],
    offline: false,
    attempts: 0,
  };
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      compatibilityDate: "2026-11-01",
      script: bundle.outputFiles[0].text,
      durableObjects: { JOURNALS: { className: "Journal", useSQLite: true } },
      resourcePersistencePath: persist,
      cf: false,
      bindings: { PROJECTS: JSON.stringify(projects) },
      serviceBindings: {
        async SINK(req) {
          const body = (await req.json()) as never[];
          sink.attempts++;
          if (req.url.endsWith("facts")) {
            if (sink.offline) return new LocalResponse(null, { status: 503 });
            sink.facts.push(...body);
          } else if (req.url.endsWith("events")) {
            if (sink.offline) return new LocalResponse(null, { status: 503 });
            sink.events.push(...body);
          } else sink.identities.push(...body);
          return new LocalResponse(null, { status: 204 });
        },
      },
    }),
  );
  const send = async (
    body: unknown,
    project: Project = demo,
    headers: Record<string, string> = {},
  ) =>
    mf.dispatchFetch("https://test.invalid/batch/", {
      method: "POST",
      headers: { "X-Project-Key": project.key, ...headers },
      body: JSON.stringify(body),
    });
  const admin = async (op: string, project: Project = demo, id = "") => {
    const res = await mf.dispatchFetch("https://test.invalid/admin/" + op, {
      method: op === "status" ? "GET" : "POST",
      headers: {
        Authorization: "Bearer " + project.adminKey,
        "X-Waymark-Distinct-Id": id,
      },
    });
    if (!res.ok) throw new Error("admin request failed " + res.status);
    return res.json() as Promise<Record<string, unknown>>;
  };
  await mf.ready;
  return { mf, sink, send, admin, dispose: () => mf.dispose() };
}

export async function eventually(
  check: () => Promise<boolean> | boolean,
  timeout = 10000,
) {
  const start = Date.now();
  while (!(await check())) {
    if (Date.now() - start > timeout)
      throw new Error("Timed out waiting for delivery");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
