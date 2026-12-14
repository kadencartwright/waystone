import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js"
import type { Row } from "@waystone/core/studio"
import { listenerProfiles, type ListenerProfile } from "./listenerSources.js"
import { byteLength, check, snapshot } from "@waystone/core/studioSql"

const listenColumns = { row_id: "TEXT", ...listenerProfiles["sql-server-listens"].columns } as const
export const listenerModels = {
  blended: { key: "row_id", columns: listenColumns },
  snapshot: {
    key: "row_id",
    columns: { ...listenColumns, day: "TEXT", title: "TEXT", series: "TEXT" },
  },
} as const
export type ListenerModel = keyof typeof listenerModels
type Partition = { index: number; count: number }
type Listen = {
  user_id: string | null
  content_id: string | null
  occurred_ms: number | null
  progress: number | null
}
type Generation = { epoch: number; cursor: string; finished: number }
type Group = { k: string; member: string }
const day = 86_400_000
const cutoff = (now: number) => (Math.floor(now / day) - 32) * day
const chicago = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Chicago",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
})

// Keep the original identity in each key. The two hex digits only distribute
// ranges, so hash collisions can never combine listens or listener groups.
function bucketed(value: string) {
  let h = 2166136261
  for (let i = 0; i < value.length; i++) h = Math.imul(h ^ value.charCodeAt(i), 16777619)
  const k = (h & 255).toString(16).padStart(2, "0") + value
  check(k.length <= 1024 && !k.includes("\0"), "Listener output key exceeds the Iceberg key limit")
  return k
}

function width(count: number) {
  check(
    Number.isInteger(count) && count >= 1 && count <= 256 && !(count & (count - 1)),
    "Invalid listener partition count",
  )
  return 256 / count
}

export function listenerPartition(key: string, count: number) {
  check(/^[0-9a-f]{2}/.test(key), "Invalid listener key")
  return Math.floor(parseInt(key.slice(0, 2), 16) / width(count))
}

function bounds({ index, count }: Partition) {
  const size = width(count)
  check(Number.isInteger(index) && index >= 0 && index < count, "Invalid listener partition")
  const hex = (n: number) => (n === 256 ? "g" : n.toString(16).padStart(2, "0"))
  return [hex(index * size), hex((index + 1) * size)]
}

function batchSize(limit: number) {
  check(Number.isInteger(limit) && limit > 0 && limit <= 10000, "Invalid listener batch size")
  return limit
}

function group(row: Listen) {
  return bucketed(JSON.stringify([row.user_id, row.content_id, Math.floor(row.occurred_ms! / day)]))
}

const sources = {
  "sql-server-listens": "base",
  "mixpanel-history": "mix",
  "r2-observations": "observations",
  "sanity-content": "content",
} as const
const fields = ["user_id", "content_id", "occurred_ms", "progress"] as const
const columns = fields.join(",")

// All mutations are synchronous and belong in the caller's transactionSync,
// alongside its checkpoint. No source changes are admitted while reading or
// acknowledging a publication. SQL and Mixpanel each have one compact copy.
// Only the rolling window needs the additional listener-group index.
export class ListenerIncremental {
  private prefix: string
  constructor(
    private db: SqlStorage,
    namespace: string,
    // First publication reads complete partitions, so it needs no per-key
    // change journal. Subsequent replacement snapshots still issue deletes.
    private cold = false,
    private activeModels: readonly ListenerModel[] = ["blended", "snapshot"],
  ) {
    this.prefix = "ws_li_" + bytesToHex(sha256(utf8ToBytes(namespace))).slice(0, 24) + "_"
    this.initialize()
  }

  private initialize() {
    const p = this.prefix
    for (const name of ["base", "mix"])
      this.db.exec(`CREATE TABLE IF NOT EXISTS ${p}${name}(
        k TEXT PRIMARY KEY, epoch INTEGER, user_id TEXT, content_id TEXT, occurred_ms INTEGER, progress REAL
      ) WITHOUT ROWID`)
    this.db.exec(`CREATE TABLE IF NOT EXISTS ${p}observations(
      k TEXT PRIMARY KEY, epoch INTEGER, id TEXT, user_id TEXT, content_id TEXT, occurred_ms INTEGER, progress REAL
    ) WITHOUT ROWID`)
    this.db.exec(`CREATE INDEX IF NOT EXISTS ${p}by_listen ON ${p}observations(id)`)
    this.db.exec(`CREATE TABLE IF NOT EXISTS ${p}content(
      k TEXT PRIMARY KEY, epoch INTEGER, title TEXT, series TEXT
    ) WITHOUT ROWID`)
    this.db.exec(`CREATE TABLE IF NOT EXISTS ${p}active(
      k TEXT, member TEXT, content_id TEXT, occurred_ms INTEGER, progress REAL, PRIMARY KEY(k,member)
    ) WITHOUT ROWID`)
    this.db.exec(`CREATE INDEX IF NOT EXISTS ${p}aging ON ${p}active(occurred_ms)`)
    this.db.exec(`CREATE INDEX IF NOT EXISTS ${p}by_content ON ${p}active(content_id,k)`)
    this.db.exec(`CREATE TABLE IF NOT EXISTS ${p}pending(k TEXT PRIMARY KEY, cursor TEXT) WITHOUT ROWID`)
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS ${p}dirty(model TEXT, k TEXT, PRIMARY KEY(model,k)) WITHOUT ROWID`,
    )
    this.db.exec(`CREATE TABLE IF NOT EXISTS ${p}feeds(
      profile TEXT PRIMARY KEY, generation TEXT, epoch INTEGER, cursor TEXT, finished INTEGER
    ) WITHOUT ROWID`)
  }

  reset() {
    for (const name of [...Object.values(sources), "active", "pending", "dirty", "feeds"])
      this.db.exec("DROP TABLE IF EXISTS " + this.prefix + name)
    this.initialize()
  }

  private generation(profile: ListenerProfile, generation: string) {
    check(Object.hasOwn(sources, profile) && generation.length > 0, "Invalid listener feed")
    const t = this.prefix + "feeds"
    this.db.exec(
      `INSERT INTO ${t} VALUES(?,?,1,'',0) ON CONFLICT(profile) DO UPDATE SET
       generation=excluded.generation,epoch=epoch+1,cursor='',finished=0 WHERE generation<>excluded.generation`,
      profile,
      generation,
    )
    return this.db.exec<Generation>(`SELECT epoch,cursor,finished FROM ${t} WHERE profile=?`, profile).one()
  }

  private listen(id: string): Listen | undefined {
    const p = this.prefix
    const mix = id[2] === "m"
    if (!mix) {
      // R2 wins even over a newer SQL record. Pick each field separately,
      // preserving sub-millisecond clocks and lossless decimal sequence numbers.
      const rows = this.db.exec<Listen>(
        `SELECT ${columns} FROM ${p}observations WHERE id=?
        ORDER BY json_extract(k,'$[1]') DESC, length(json_extract(k,'$[2]')) DESC,
        json_extract(k,'$[2]') DESC, json_extract(k,'$[3]') DESC`,
        id,
      )
      let result: Listen | undefined
      for (const row of rows) {
        if (!result) result = { ...row }
        else {
          result.user_id ??= row.user_id
          result.content_id ??= row.content_id
          result.occurred_ms ??= row.occurred_ms
          result.progress ??= row.progress
        }
      }
      if (result) return result
    }
    return this.db
      .exec<Listen>(`SELECT ${columns} FROM ${p}${mix ? "mix" : "base"} WHERE k=?`, id)
      .toArray()[0]
  }

  private dirty(model: ListenerModel, key: string) {
    if (!this.cold && this.activeModels.includes(model))
      this.db.exec(`INSERT OR IGNORE INTO ${this.prefix}dirty VALUES(?,?)`, model, key)
  }

  private apply(profile: ListenerProfile, key: string, row: Row | undefined, epoch: number, start: number) {
    const table = this.prefix + sources[profile]
    if (profile === "sanity-content") {
      if (!this.activeModels.includes("snapshot")) return
      const old = this.cold
        ? undefined
        : this.db.exec<Row>(`SELECT title,series FROM ${table} WHERE k=?`, key).toArray()[0]
      if (row)
        this.db.exec(`INSERT OR REPLACE INTO ${table} VALUES(?,?,?,?)`, key, epoch, row.title, row.series)
      else this.db.exec(`DELETE FROM ${table} WHERE k=?`, key)
      if (!this.cold && (old?.title !== row?.title || old?.series !== row?.series))
        this.db.exec(`INSERT OR REPLACE INTO ${this.prefix}pending VALUES(?,'')`, key)
      return
    }
    const observation = profile === "r2-observations"
    let id: string
    if (observation) {
      if (row) {
        check(
          key === JSON.stringify([row.listen_id, row.created_exact, row.extraction_sequence, row.batch_id]),
          "Invalid observation key",
        )
        id = bucketed("l" + row.listen_id)
      } else {
        const prev = this.db.exec<{ id: string }>(`SELECT id FROM ${table} WHERE k=?`, key).toArray()[0]
        if (!prev) return
        id = prev.id
      }
    } else id = bucketed((profile === "mixpanel-history" ? "m" : "l") + key)
    const before = this.listen(id)
    if (row) {
      const values = fields.map((f) => row[f])
      if (observation)
        this.db.exec(`INSERT OR REPLACE INTO ${table} VALUES(?,?,?,?,?,?,?)`, key, epoch, id, ...values)
      else this.db.exec(`INSERT OR REPLACE INTO ${table} VALUES(?,?,?,?,?,?)`, id, epoch, ...values)
    } else this.db.exec(`DELETE FROM ${table} WHERE k=?`, observation ? key : id)
    const after = this.listen(id)
    if ((!before && !after) || (before && after && fields.every((f) => before[f] === after[f]))) return
    this.dirty("blended", id)
    if (!this.activeModels.includes("snapshot")) return
    // A correction can change both the identity and date of an event.
    if (before && before.occurred_ms !== null) {
      const k = group(before)
      const removed = this.db.exec(`DELETE FROM ${this.prefix}active WHERE k=? AND member=?`, k, id)
      if (removed.rowsWritten) this.dirty("snapshot", k)
    }
    if (after && after.occurred_ms !== null && after.occurred_ms >= start) {
      const k = group(after)
      this.db.exec(
        `INSERT OR REPLACE INTO ${this.prefix}active VALUES(?,?,?,?,?)`,
        k,
        id,
        after.content_id,
        after.occurred_ms,
        after.progress,
      )
      this.dirty("snapshot", k)
    }
  }

  ingest(profile: ListenerProfile, rows: Row[], deleted: string[], generation: string, now = Date.now()) {
    const { epoch, finished } = this.generation(profile, generation)
    if (finished) return
    const spec = listenerProfiles[profile]
    snapshot(spec.columns, rows)
    const start = cutoff(now)
    for (const row of rows) {
      const key = row[spec.key]
      check(typeof key === "string" && !!key.trim(), "Missing listener row key")
      this.apply(profile, key, row, epoch, start)
    }
    for (const key of deleted) this.apply(profile, key, undefined, epoch, start)
  }

  // A full replacement can omit arbitrary previous keys. Sweep each old key
  // at most once in bounded pages; ordinary deltas never enter this path.
  finish(profile: ListenerProfile, generation: string, full: boolean, limit = 500, now = Date.now()) {
    // A zero-length delta leaves the lake head unchanged. The next nonempty
    // update can reuse that generation ID, so never seal it as a full snapshot.
    if (!full) return true
    const { epoch, cursor, finished } = this.generation(profile, generation)
    if (finished) return true
    if (epoch > 1) {
      const t = this.prefix + sources[profile]
      const page = this.db
        .exec<{ k: string; epoch: number }>(
          `SELECT k,epoch FROM ${t} WHERE k>? ORDER BY k LIMIT ?`,
          cursor,
          batchSize(limit),
        )
        .toArray()
      for (const r of page)
        if (r.epoch !== epoch) {
          const raw = profile === "sql-server-listens" || profile === "mixpanel-history" ? r.k.slice(3) : r.k
          this.apply(profile, raw, undefined, epoch, cutoff(now))
        }
      if (page.length === limit) {
        this.db.exec(`UPDATE ${this.prefix}feeds SET cursor=? WHERE profile=?`, page.at(-1)!.k, profile)
        return false
      }
    }
    this.db.exec(`UPDATE ${this.prefix}feeds SET finished=1 WHERE profile=?`, profile)
    return true
  }

  refresh(now: number, limit = 500) {
    const p = this.prefix
    const expired = this.db
      .exec<Group>(
        `SELECT k,member FROM ${p}active WHERE occurred_ms<? ORDER BY occurred_ms LIMIT ?`,
        cutoff(now),
        batchSize(limit),
      )
      .toArray()
    for (const { k, member } of expired) {
      this.db.exec(`DELETE FROM ${p}active WHERE k=? AND member=?`, k, member)
      this.dirty("snapshot", k)
    }
    let budget = limit - expired.length
    // A single episode can appear in many groups. Save a cursor rather than
    // fanning a content edit out to every listener in one transaction.
    while (budget > 0) {
      const pending = this.db
        .exec<{ k: string; cursor: string }>(`SELECT k,cursor FROM ${p}pending LIMIT 1`)
        .toArray()[0]
      if (!pending) return true
      const groups = this.db
        .exec<{ k: string }>(
          `SELECT DISTINCT k FROM ${p}active WHERE content_id=? AND k>? ORDER BY k LIMIT ?`,
          pending.k,
          pending.cursor,
          budget,
        )
        .toArray()
      for (const g of groups) this.dirty("snapshot", g.k)
      if (groups.length === budget)
        this.db.exec(`UPDATE ${p}pending SET cursor=? WHERE k=?`, groups.at(-1)!.k, pending.k)
      else this.db.exec(`DELETE FROM ${p}pending WHERE k=?`, pending.k)
      budget -= Math.max(1, groups.length)
    }
    return false
  }

  partitions(model: ListenerModel, count: number) {
    width(count)
    const result: number[] = []
    for (let index = 0; index < count; index++) {
      const range = bounds({ index, count })
      if (
        this.db
          .exec(`SELECT 1 FROM ${this.prefix}dirty WHERE model=? AND k>=? AND k<? LIMIT 1`, model, ...range)
          .toArray().length
      )
        result.push(index)
    }
    return result
  }

  private render(model: ListenerModel, k: string): Row | undefined {
    if (model === "blended") {
      const item = this.listen(k)
      return item && { row_id: k, listen_id: k.slice(3), ...item }
    }
    const winner = this.db
      .exec<{ member: string; progress: number | null; first_ms: number }>(
        `
      SELECT member,progress,min(occurred_ms) OVER () AS first_ms FROM ${this.prefix}active
      WHERE k=? ORDER BY progress DESC,substr(member,4),member LIMIT 1`,
        k,
      )
      .toArray()[0]
    if (!winner) return undefined
    const [user_id, content_id] = JSON.parse(k.slice(2)) as [string | null, string | null, number]
    const content = this.db
      .exec<Row>(`SELECT title,series FROM ${this.prefix}content WHERE k=?`, content_id)
      .toArray()[0]
    const [month, date, year] = chicago.format(winner.first_ms).split("/")
    return {
      row_id: k,
      user_id,
      content_id,
      listen_id: winner.member.slice(3),
      progress: winner.progress,
      occurred_ms: winner.first_ms,
      day: year + "-" + month + "-" + date,
      title: content?.title ?? null,
      series: content?.series ?? null,
    }
  }

  read(
    model: ListenerModel,
    after: string,
    limit: number,
    full = false,
    partition: Partition = { index: 0, count: 1 },
  ): { rows: Row[]; deleted: string[]; next?: string } {
    const p = this.prefix
    const [lo, hi] = bounds(partition)
    // Pass one exclusive lower bound so SQLite always seeks directly to the
    // cursor. The partition prefix itself can never be a complete row key.
    const args = [after > lo ? after : lo, hi, batchSize(limit) + 1]
    const range = (table: string, col = "k") =>
      `SELECT DISTINCT ${col} AS k FROM ${p}${table} WHERE ${col}>? AND ${col}<? ORDER BY ${col} LIMIT ?`
    let keys: { k: string }[]
    if (!full)
      keys = this.db
        .exec<{ k: string }>(
          `SELECT k FROM ${p}dirty WHERE model=? AND k>? AND k<? ORDER BY k LIMIT ?`,
          model,
          ...args,
        )
        .toArray()
    else if (model === "snapshot") keys = this.db.exec<{ k: string }>(range("active"), ...args).toArray()
    else
      keys = this.db
        .exec<{ k: string }>(
          `SELECT k FROM (${range("base")}) UNION SELECT k FROM (${range("mix")})
      UNION SELECT k FROM (${range("observations", "id")}) ORDER BY k LIMIT ?`,
          ...args,
          ...args,
          ...args,
          limit + 1,
        )
        .toArray()
    const rows: Row[] = [],
      deleted: string[] = []
    let bytes = 0
    for (const { k } of keys.slice(0, limit)) {
      const row = this.render(model, k)
      const size = byteLength(JSON.stringify(row ?? k)) + byteLength(k) + 160
      if (bytes + size > 350 * 1024) break
      bytes += size
      if (row) rows.push(row)
      else deleted.push(k)
    }
    const n = rows.length + deleted.length
    check(n > 0 || !keys.length, "Listener row exceeds page limit", 413)
    return { rows, deleted, next: n < keys.length ? keys[n - 1].k : undefined }
  }

  ack(model: ListenerModel, limit = 500) {
    const table = this.prefix + "dirty"
    this.db.exec(
      `DELETE FROM ${table} WHERE model=? AND k IN (SELECT k FROM ${table} WHERE model=? LIMIT ?)`,
      model,
      model,
      batchSize(limit),
    )
    return this.db.exec(`SELECT 1 FROM ${table} WHERE model=? LIMIT 1`, model).toArray().length === 0
  }
}
