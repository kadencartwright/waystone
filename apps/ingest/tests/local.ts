import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { build } from "esbuild";
import {
  Miniflare,
  convertV4MiniflareOptions,
  Response as LocalResponse,
} from "miniflare";
import type {
  DenialRow,
  EventRow,
  FactRow,
  IdentityFact,
  IdentityRow,
  LinkRow,
  RepeatRow,
} from "@waystone/protocol/contract";
import type { Project } from "../src/config.ts";
import { lake } from "./lake.ts";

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
  // A directory. Lets a flags Worker in another local instance find the
  // profiles and read the same D1.
  registry?: string,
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
  // What each stream was sent. A row is queryable as soon as it arrives,
  // unless its table is held back like a file that has not rolled yet.
  const tables = lake();
  const sink = {
    events: [] as EventRow[],
    identity_facts: [] as IdentityFact[],
    identities: [] as IdentityRow[],
    links: [] as LinkRow[],
    denials: [] as DenialRow[],
    repeats: [] as RepeatRow[],
    // When rows claim to have arrived.
    clock: () => Date.now(),
    facts: [] as FactRow[],
    offline: false,
    attempts: 0,
    held: new Set<string>(),
    waiting: [] as (() => void)[],
    release() {
      sink.held.clear();
      for (const land of sink.waiting.splice(0)) land();
    },
  };
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      name: "ingest",
      unsafeDevRegistryPath: registry,
      modules: true,
      compatibilityDate: "2026-11-01",
      script: bundle.outputFiles[0].text,
      durableObjects: {
        PROFILES: { className: "Profile", useSQLite: true },
        CONTROL: { className: "Control", useSQLite: true },
      },
      d1Databases: { DB: "profiles" },
      resourcePersistencePath: persist ?? (registry && join(registry, "state")),
      cf: false,
      bindings: {
        PROJECTS: JSON.stringify(projects),
        WAREHOUSE: "account_lake",
        BASIN_SQL_TOKEN: "local-only-sql-token",
      },
      serviceBindings: {
        async SINK(req) {
          const body = (await req.json()) as never[];
          const name = new URL(req.url).pathname.slice(
            1,
          ) as keyof typeof tables.add;
          sink.attempts++;
          if (sink.offline) return new LocalResponse(null, { status: 503 });
          sink[name].push(...body);
          const at = sink.clock();
          const land = () => body.forEach((row) => tables.add[name](row, at));
          if (sink.held.has(name)) sink.waiting.push(land);
          else land();
          return new LocalResponse(null, { status: 204 });
        },
        async BASIN_SQL(req) {
          const { query } = (await req.json()) as { query: string };
          const rows = await tables.query(query);
          return LocalResponse.json({ success: true, result: { rows } });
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
  // Run the identity fold until it has nothing left to decide.
  const fold = async (project: Project = demo) => {
    for (let i = 0; i < 20; i++) {
      const { state } = await admin("fold", project);
      if (state === "idle") return;
      if (state !== "started" && state !== "folded")
        throw new Error("Fold stopped: " + state);
    }
    throw new Error("Fold never finished");
  };
  // Talks to a user's object directly. With no changes it returns the traits.
  const stored = async (
    id: string,
    project: Project = demo,
    changes: unknown[] = [],
  ) => {
    const namespace = await mf.getDurableObjectNamespace("PROFILES");
    const response = await namespace
      .get(namespace.idFromName(project.id + "\u001f" + id))
      .fetch("https://local.invalid/", {
        method: "POST",
        body: JSON.stringify(changes),
      });
    return (await response.json()) as Record<string, unknown>;
  };
  // What D1 holds for a user, or null without a row.
  const copied = async (id: string, project: Project = demo) => {
    const namespace = await mf.getDurableObjectNamespace("PROFILES");
    const object = namespace.idFromName(project.id + "\u001f" + id).toString();
    const traits = await db
      .prepare("SELECT traits FROM profiles WHERE object=?")
      .bind(object)
      .first<string>("traits");
    return traits === null
      ? null
      : (JSON.parse(traits) as Record<string, unknown>);
  };
  await mf.ready;
  const db = await mf.getD1Database("DB");
  const schema = await readFile("migrations/0001_profiles.sql", "utf8");
  await db
    .prepare(schema.replace("CREATE TABLE", "CREATE TABLE IF NOT EXISTS"))
    .run();
  return {
    mf,
    db,
    sink,
    lake: tables,
    send,
    admin,
    fold,
    stored,
    copied,
    dispose: async () => {
      await mf.dispose();
      tables.close();
    },
  };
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
