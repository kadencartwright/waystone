import * as Effect from "effect/Effect"
import { basinLayer } from "../src/worker/basinSql.ts"
import { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, it, vi } from "vitest"
import { configuredEnvironments, listSources, pullSourceEffect } from "../src/worker/sources.ts"

const pullSource = (...args: Parameters<typeof pullSourceEffect>) =>
  Effect.runPromise(pullSourceEffect(...args).pipe(Effect.provide(basinLayer())))

const columns = { user_id: "TEXT", n: "INTEGER", weight: "REAL" }
const json = { kind: "json", url: "https://data.invalid/snapshot?day=7", token: "secret", columns }
const csv = { ...json, kind: "csv" }
const lake = { warehouse: "a".repeat(32) + "_my-bucket", token: "lake-token" }
const events = { ...lake, kind: "lake-events", fromMs: 100, toMs: 200 }
const raw = (source: object, name = "users") => JSON.stringify({ pilot: { [name]: source } })
const member = { user_id: "42", n: 5, weight: 1.5 }

function pages(...responses: (Response | Error)[]) {
  const fetch = vi.fn(async (_url: URL, _init: RequestInit) => {
    const response = responses.shift()
    if (!response || response instanceof Error) throw response
    return response
  })
  vi.stubGlobal("fetch", fetch)
  return fetch
}
afterEach(() => vi.unstubAllGlobals())

describe("Operator-owned sources", () => {
  it("lists only public metadata and only pulls named sources in the current environment", async () => {
    const fetch = pages()
    expect(configuredEnvironments(undefined)).toEqual([])
    expect(configuredEnvironments("")).toEqual([])
    expect(configuredEnvironments(raw(json))).toEqual(["pilot"])
    expect(listSources(raw(json), "pilot")).toEqual([{ name: "users", kind: "json", everyMinutes: 15 }])
    expect(listSources(raw(json), "elsewhere")).toEqual([])
    await expect(pullSource(raw(json), "elsewhere", "users")).rejects.toThrow("Unknown warehouse source")
    await expect(pullSource(raw(json), "pilot", "https://data.invalid/")).rejects.toThrow(
      "Unknown warehouse source",
    )
    expect(fetch).not.toHaveBeenCalled()
  })

  it("fails closed on invalid destinations, cadences, fields, SQL and ranges", () => {
    for (const v of [
      "not json",
      "[]",
      raw(json, "events"),
      raw(json, "ws_hidden"),
      raw(json, "sqlite_schema"),
      raw({ ...json, everyMinutes: 1 }),
      raw({ ...json, everyMinutes: 1441 }),
      raw({ ...json, url: "http://origin.invalid/snapshot" }),
      raw({ ...json, url: "https://user:secret@origin.invalid/" }),
      raw({ ...json, url: json.url + "&cursor=1" }),
      raw({ ...json, columns: { email: "BLOB" } }),
      raw({ ...json, columns: { "unsafe name": "TEXT" } }),
      raw({ ...events, kind: "fake" }),
      raw({ ...events, query: "SELECT 1" }),
      raw({ ...events, lookbackHours: 1 }),
      raw({ ...events, toMs: undefined }),
      raw({ ...lake, kind: "iceberg", table: "test.table;", columns }),
      raw({ ...events, warehouse: lake.warehouse + "/other" }),
      raw({ ...lake, kind: "lake-facts", lookbackHours: null }),
    ])
      expect(() => configuredEnvironments(v)).toThrow(/^Invalid warehouse source configuration$/)
  })

  it("treats cursors as opaque values on the original HTTPS endpoint, and retries a failed page only", async () => {
    const nextCursor = "https://elsewhere.invalid/export?a=b&x=y"
    const fetch = pages(
      Response.json({ rows: [member], nextCursor }),
      new Response("unavailable", { status: 503 }),
      Response.json({ rows: [{ ...member, user_id: "43", n: null }], nextCursor: null }),
    )
    expect(await pullSource(raw(json), "pilot", "users")).toEqual({
      columns,
      rows: [member, { ...member, user_id: "43", n: null }],
    })
    expect(fetch).toHaveBeenCalledTimes(3)
    const urls = fetch.mock.calls
    for (const [i, [u, init]] of urls.entries()) {
      expect(u.origin).toBe("https://data.invalid")
      expect(u.searchParams.get("day")).toBe("7")
      expect(u.searchParams.get("cursor")).toBe(i ? nextCursor : null)
      expect(init.method).toBe("GET")
      expect(init.redirect).toBe("manual")
      expect((init.headers as Headers).get("authorization")).toBe("Bearer secret")
    }
  })

  it("rejects redirects, partial, circular and indefinitely paged responses without returning partial rows", async () => {
    for (const status of [206, 301, 401, 429]) {
      const fetch = pages(
        new Response("not a page", { status, headers: { Location: "https://other.invalid" } }),
      )
      await expect(pullSource(raw(json), "pilot", "users")).rejects.toThrow("HTTP " + status)
      expect(fetch).toHaveBeenCalledTimes(1)
    }
    const page = (cursor: string) => Response.json({ rows: [member], nextCursor: cursor })
    const circular = pages(page("x"), page("x"))
    await expect(pullSource(raw(json), "pilot", "users")).rejects.toThrow("pagination")
    expect(circular).toHaveBeenCalledTimes(2)
    const unending = pages(...Array.from({ length: 13 }, (_, i) => page(String(i))))
    await expect(pullSource(raw(json), "pilot", "users")).rejects.toThrow("pagination")
    expect(unending).toHaveBeenCalledTimes(12)
  })

  it("does not expose credentials or response bodies when network reads or JSON decoding fail", async () => {
    pages(new Error("secret"), new Error("secret"))
    await expect(pullSource(raw(json), "pilot", "users")).rejects.toThrow(/^Source request failed$/)
    pages(new Response("secret invalid body"))
    await expect(pullSource(raw(json), "pilot", "users")).rejects.toThrow(/^Could not read source snapshot$/)
    pages(Response.json({ success: false, errors: [{ message: "secret" }], result: { rows: [] } }))
    await expect(pullSource(raw(events), "pilot", "users")).rejects.toThrow(
      /^Source response does not match its schema$/,
    )
  })

  it("checks UTF-8 byte size across pages, row limits, field types and schema drift", async () => {
    for (const v of [
      [{ ...member, n: 0.5 }],
      [{ ...member, user_id: 1 }],
      [{ ...member, extra: 1 }],
      [{ user_id: "x", n: 1 }],
      [{ ...member, user_id: "é".repeat(16385) }],
      { rows: [member], next: "more" },
      Array(10_001).fill(member),
      Array(100).fill({ ...member, user_id: "é".repeat(16_000) }),
    ]) {
      pages(Response.json(v))
      await expect(pullSource(raw(json), "pilot", "users")).rejects.toThrow()
    }
    pages(
      new Response(" ".repeat(2_500_000) + '{"rows":[],"nextCursor":"more"}'),
      new Response(" ".repeat(2_500_000) + "[]"),
    )
    await expect(pullSource(raw(json), "pilot", "users")).rejects.toThrow("limit")
    pages(Response.json([]))
    expect(await pullSource(raw(json), "pilot", "users")).toEqual({ rows: [], columns })
  })

  it("handles CSV header order, UTF-8 BOM, embedded delimiters, quotes, line breaks and trailing blanks", async () => {
    pages(new Response('\uFEFFweight,user_id,n\r\n3.5,"A,""B""\nC",3\r\n-2e-3,001,'))
    expect((await pullSource(raw(csv), "pilot", "users")).rows).toEqual([
      { weight: 3.5, user_id: 'A,"B"\nC', n: 3 },
      { weight: -0.002, user_id: "001", n: null },
    ])
    for (const text of [
      "",
      "n,n,n",
      "n,user_id,weight\n1,a",
      'n,user_id,weight\n1,"bad,3',
      "n,user_id,weight\n1,x,0x02",
    ]) {
      pages(new Response(text))
      await expect(pullSource(raw(csv), "pilot", "users")).rejects.toThrow("schema")
    }
  })
})

it("executes the scoped Basin readers with real SQLite window functions, joins and retry rules", async () => {
  using db = new DatabaseSync(":memory:")
  db.exec(`
    ATTACH ':memory:' AS waymark;
    CREATE TABLE waymark.events(project_id,uuid,source,distinct_id,event,properties_json,occurred_at_ms,session_id,received_at_ms);
    INSERT INTO waymark.events VALUES
      ('pilot','a','server','device','Visit','{}',100,'s',1),
      ('pilot','a','server','device','Visit','{}',100,'s',1),
      ('pilot','a','browser','tablet','Open','{}',101,NULL,6),
      ('pilot','a','server','device','Duplicate','{}',180,'s',7),
      ('pilot','b','server','device','Old','{}',99,'s',2),
      ('pilot','b','server','device','Retry','{}',150,'s',7),
      ('pilot','c','server','device','Later','{}',200,'s',8),
      ('pilot','c','server','device','Retry earlier','{}',115,'s',9),
      ('pilot','d','public','device','Opted out','{}',120,'s',40),
      ('pilot','e','server','erased','Erased','{}',120,'s',5),
      ('other','a','server','device','Other','{}',110,'s',0);
    CREATE TABLE waymark.identities(project_id,distinct_id,person_id,kind,properties_json,version);
    INSERT INTO waymark.identities VALUES
      ('pilot','device','device','profile','{}',1),
      ('pilot','device','linked','link','{}',5),
      ('pilot','device','thief','decision','{}',9),
      ('pilot','erased','erased','profile','{}',3),
      ('other','device','foreign','link','{}',99);
    CREATE TABLE waymark.denials(project_id,distinct_id,reason,denied,revision,at_ms);
    INSERT INTO waymark.denials VALUES
      ('pilot','linked','consent',1,1,30),
      ('pilot','erased','erasure',1,2,50),
      ('other','device','erasure',1,1,0);
    CREATE TABLE waymark.facts(project_id, fact_id, kind, subject, unit, flag, variant, experiment, metric,
      event_uuid, source, design, detail, version, occurred_at_ms, value);
    INSERT INTO waymark.facts(project_id,fact_id,kind,occurred_at_ms,value) VALUES
      ('pilot','x','outcome',120,1),('pilot','x','outcome',120,1),('other','x','outcome',120,2),
      ('pilot','y','outcome',120,1),('pilot','y','outcome',200,2);
    CREATE TABLE waymark.users(project_id,user_id,n,weight);
    INSERT INTO waymark.users VALUES ('pilot','42',5,1.5),('other','0',1,99);
  `)
  const requests: string[] = []
  vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
    expect(url.href).toBe(
      "https://api.sql.cloudflarestorage.com/api/v1/accounts/" +
        "a".repeat(32) +
        "/basin-sql/query/my-bucket",
    )
    expect(init.method).toBe("POST")
    expect((init.headers as Headers).get("authorization")).toBe("Bearer lake-token")
    const { warehouse, query } = JSON.parse(String(init.body))
    expect(warehouse).toBe(lake.warehouse)
    expect(query).toMatch(/LIMIT 10001$/)
    requests.push(query)
    return Response.json({ success: true, result: { rows: db.prepare(query).all() } })
  })
  const config = JSON.stringify({
    pilot: {
      events,
      people: { ...lake, kind: "lake-identities" },
      facts: { ...events, kind: "lake-facts" },
      external: { ...lake, kind: "iceberg", table: "waymark.users", columns },
    },
  })
  const read = (name: string) => pullSource(config, "pilot", name).then((x) => x.rows)
  expect((await read("events")).sort((a, b) => String(a.source).localeCompare(String(b.source)))).toEqual([
    {
      uuid: "a",
      source: "browser",
      user_id: "tablet",
      event: "Open",
      timestamp: 101,
      session_id: null,
      properties: "{}",
    },
    {
      uuid: "a",
      source: "server",
      user_id: "linked",
      event: "Visit",
      timestamp: 100,
      session_id: "s",
      properties: "{}",
    },
  ])
  expect(await read("people")).toEqual([
    { distinct_id: "device", user_id: "linked", kind: "link", properties: "{}", version: 5 },
  ])
  expect(await read("facts")).toMatchObject([{ fact_id: "x", value: 1 }])
  expect(await read("external")).toEqual([member])
  expect(requests).toHaveLength(4)
})

it("keeps the published Worker snapshot when the second page of a refresh fails", async () => {
  const { local } = await import("../scripts/local.ts")
  const { Response } = await import("miniflare")
  const admin = crypto.randomUUID()
  let fail = false
  const mf = await local({
    admin,
    secret: crypto.randomUUID(),
    sources: raw(json),
    outboundService: {
      type: "fetcher",
      handler: async (req) => {
        if (req.headers.get("authorization") !== "Bearer secret")
          return new Response("unauthorized", { status: 401 })
        if (new URL(req.url).searchParams.get("cursor"))
          return fail
            ? new Response("private diagnostic", { status: 422 })
            : Response.json({ rows: [{ ...member, user_id: "43" }] })
        return Response.json({ rows: [{ ...member, n: fail ? 100 : 5 }], nextCursor: "second" })
      },
    },
  })
  try {
    const call = (body: unknown) =>
      mf.dispatchFetch("https://test.invalid/v1/pilot/studio", {
        method: "POST",
        headers: { Authorization: "Bearer " + admin, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      })
    const refresh = () => call({ op: "refresh", name: "users" })
    const preview = () =>
      call({
        op: "preview",
        query: {
          name: "query",
          title: "Sample",
          params: {},
          sql: "SELECT * FROM users ORDER BY user_id",
          ttlSeconds: 0,
          chart: "table",
        },
        values: {},
      }).then((r) => r.json())
    expect((await refresh()).status).toBe(200)
    const expected = { rows: [member, { ...member, user_id: "43" }] }
    expect(await preview()).toMatchObject(expected)
    expect(
      (
        await call({
          op: "model",
          name: "eligible",
          expected: 0,
          everyMinutes: 15,
          sql: "SELECT user_id FROM users",
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await call({
          op: "save",
          query: {
            name: "eligible_people",
            title: "Eligible",
            chart: "table",
            ttlSeconds: 90,
            params: {},
            sql: "SELECT user_id FROM eligible",
          },
          expected: 0,
        })
      ).status,
    ).toBe(200)
    const report = { name: "eligible_people", version: 1, values: {} }
    const read = () => call({ op: "run", ...report }).then((r) => r.json())
    expect(await read()).toMatchObject({ cached: false, stale: false })
    fail = true
    const error = await refresh()
    expect(error.status).toBe(502)
    expect(await error.json()).toEqual({ error: "Source returned HTTP 422" })
    expect(await preview()).toMatchObject({ ...expected, stale: true })
    expect(await read()).toMatchObject({ cached: true, stale: true })
    expect((await call({ op: "freeze", ...report, key: "pilot_members" })).status).toBe(409)
    const materialize = () => call({ op: "refresh", name: "eligible" })
    expect((await materialize()).status).toBe(409)
    fail = false
    expect((await refresh()).status).toBe(200)
    expect((await materialize()).status).toBe(200)
    expect(await read()).toMatchObject({ cached: false, stale: false })
  } finally {
    await mf.dispose()
  }
})
