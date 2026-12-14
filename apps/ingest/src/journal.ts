import { Privacy } from "./privacy.ts";
import { DurableObject } from "cloudflare:workers";
import type { Pipeline } from "cloudflare:pipelines";
import { Data, Effect } from "effect";
import {
  validateDelivery,
  type Capture,
  type Delivery,
  type EventRow,
  type FactRow,
  type IdentityRow,
} from "@waystone/protocol/contract";
import type { Receipt, Rejection } from "./handler.ts";
import {
  CapacityError,
  initIdentity,
  materialize,
  resolve,
} from "./identity.ts";

export interface Env {
  JOURNALS: DurableObjectNamespace<Journal>;
  PROJECTS: string;
  EVENTS: Pipeline<EventRow>;
  IDENTITIES: Pipeline<IdentityRow>;
  FACTS: Pipeline<FactRow>;
}

type Queued = {
  version: number;
  received: number;
  payload: string;
  size: number;
};
const DAY = 86_400_000;
const MAX_BYTES = 3_500_000; // Headroom under Basin's 5 MB send limit.
const encoder = new TextEncoder();
const bytes = (s: string) => encoder.encode(s).byteLength;

// SQLite stores a compact UUID primary key with no secondary expiration index.
// A partition covers one UTC day. Expiration is incremental, off the write path.
function partition(day: number) {
  return "receipts_" + day;
}

export function openReceipts(sql: SqlStorage, day: number) {
  const current = partition(day);
  const prior = [1, 2, 3].map((n) => partition(day - n));
  for (const name of [current, ...prior]) {
    sql.exec(
      `CREATE TABLE IF NOT EXISTS ${name}(uuid TEXT PRIMARY KEY, conflict INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID`,
    );
  }
  const lookup = [current, ...prior]
    .map((name) => `SELECT conflict FROM ${name} WHERE uuid=?1`)
    .join(" UNION ALL ");
  return {
    lookup: lookup + " LIMIT 1",
    record: `INSERT INTO ${current}(uuid,conflict) VALUES (?,?)`,
  };
}

function prune(sql: SqlStorage, now: number) {
  const oldest = Math.floor(now / DAY) - 3;
  const expired = sql
    .exec<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type='table' AND name GLOB 'receipts_[0-9]*'",
    )
    .toArray()
    .map((r) => r.name)
    .find((n) => /^receipts_\d+$/.test(n) && Number(n.slice(9)) < oldest);
  if (!expired) return false;
  const result = sql.exec(
    `DELETE FROM ${expired} WHERE uuid IN (SELECT uuid FROM ${expired} LIMIT 5000)`,
  );
  if (result.rowsWritten < 5000) sql.exec(`DROP TABLE ${expired}`);
  return true;
}

// Journals carry customer data. Never include a payload or a transport
// exception in RPC failures, traces, or the alarm retry log.
class JournalFailure extends Data.TaggedError("JournalFailure")<{
  readonly operation: "storage" | "alarm" | "identities" | "events";
}> {}

const storageFailure = () => new JournalFailure({ operation: "storage" });

const alarmIO = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: () => new JournalFailure({ operation: "alarm" }),
  });

function send<T extends Record<string, unknown>>(
  operation: "identities" | "events",
  stream: Pipeline<T>,
  records: T[],
) {
  return Effect.tryPromise({
    try: () => stream.send(records),
    catch: () => new JournalFailure({ operation }),
  });
}

export class Journal extends DurableObject<Env> {
  private readonly sql = this.ctx.storage.sql;
  private privacy = new Privacy(this.sql, this.ctx.storage.kv);
  private day = -1;
  private receipts!: ReturnType<typeof openReceipts>;
  private failures = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS outbox(
      version INTEGER PRIMARY KEY, received INTEGER NOT NULL, payload TEXT NOT NULL, size INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS checkpoint(
      id INTEGER PRIMARY KEY, version INTEGER NOT NULL, delivered_at INTEGER NOT NULL
    )`);
    initIdentity(this.sql);
  }

  ingest(
    events: Capture[],
    project: string,
    now: number,
    trusted: boolean,
  ): Promise<Receipt | Rejection> {
    return Effect.runPromise(
      Effect.gen({ self: this }, function* () {
        // A failed transaction can leave an empty wakeup. An acknowledged
        // batch must never be stranded without an alarm.
        if ((yield* alarmIO(() => this.ctx.storage.getAlarm())) === null)
          yield* this.#schedule(1000);
        return yield* Effect.try({
          try: () => this.#append(events, project, now, trusted),
          catch: (cause) =>
            cause instanceof CapacityError ? cause : storageFailure(),
        }).pipe(
          Effect.catchIf(
            (cause): cause is CapacityError => cause instanceof CapacityError,
            (error) => Effect.succeed({ status: 413, message: error.message }),
          ),
        );
      }),
    );
  }

  #schedule(delayMs: number) {
    return alarmIO(() => this.ctx.storage.setAlarm(Date.now() + delayMs));
  }

  #append(
    events: Capture[],
    project: string,
    now: number,
    trusted: boolean,
  ): Receipt | Rejection {
    const day = Math.floor(Date.now() / DAY);
    if (this.day !== day) {
      this.receipts = openReceipts(this.sql, day);
      this.day = day;
    }
    if (events.some((event) => this.privacy.blocked(event)))
      return { status: 422, message: "Suppressed identity" };
    if (this.sql.databaseSize > 9_000_000_000) {
      return { status: 503, message: "Journal storage pressure" };
    }
    return this.ctx.storage.transactionSync(() => {
      const delivery: Delivery = { events: [], identities: [] };
      const latest = this.sql
        .exec<{ version: number }>(
          `
          SELECT max(coalesce((SELECT max(version) FROM outbox),0),
            coalesce((SELECT version FROM checkpoint WHERE id=1),0)) AS version`,
        )
        .one().version;
      let version = latest;
      const warnings: string[] = [];
      let size = 0;
      for (const event of events) {
        // Public captures retain legacy receipts. An ASCII unit separator
        // cannot appear in a validated UUID, even for non-UUID legacy IDs.
        const key = event.provenance
          ? event.provenance.source + "\u001f" + event.uuid
          : event.uuid;
        const prior = this.sql
          .exec<{ conflict: number }>(this.receipts.lookup, key)
          .toArray()[0];
        if (prior) {
          if (prior.conflict) warnings.push(event.uuid);
          continue;
        }
        const prev = delivery.identities.length;
        const conflict = materialize(
          this.sql,
          delivery,
          event,
          project,
          now,
          ++version,
          trusted && event.provenance?.source !== "browser",
        );
        this.sql.exec(this.receipts.record, key, Number(conflict));
        if (conflict) warnings.push(event.uuid);
        // A small input may expand into many linked snapshots.
        if (prev !== delivery.identities.length) {
          size += bytes(JSON.stringify(delivery.identities.slice(prev)));
          if (size > MAX_BYTES)
            throw new CapacityError("Split this identity batch");
        }
      }
      const accepted = delivery.events.length;
      if (accepted) {
        validateDelivery(delivery);
        const value = JSON.stringify(delivery);
        size = bytes(value);
        if (size > MAX_BYTES) throw new CapacityError("Split this event batch");
        this.sql.exec(
          "INSERT INTO outbox(version,received,payload,size) VALUES(?,?,?,?)",
          version,
          Date.now(),
          value,
          size,
        );
      }
      return {
        accepted,
        duplicates: events.length - accepted,
        conflicts: warnings.length,
        warnings,
      };
    });
  }

  consent(id: string, allowEvents: boolean, revision: number) {
    return this.ctx.storage.transactionSync(() =>
      this.privacy.consent(id, allowEvents, revision),
    );
  }

  erase(id: string, op: "prepare" | "purge") {
    return this.ctx.storage.transactionSync(() => this.privacy.erase(id, op));
  }

  resolve(id: string) {
    return resolve(this.sql, id);
  }

  status() {
    return Effect.runPromise(
      Effect.gen({ self: this }, function* () {
        const stats = yield* Effect.try({
          try: () => {
            const backlog = this.sql
              .exec<{ batches: number; oldest_ms: number | null }>(
                `
      SELECT (SELECT count(*) FROM outbox) AS batches, (SELECT received FROM outbox ORDER BY version LIMIT 1) AS oldest_ms`,
              )
              .one();
            const checkpoint = this.sql
              .exec("SELECT version, delivered_at FROM checkpoint WHERE id=1")
              .toArray()[0];
            return {
              ...backlog,
              checkpoint: checkpoint ?? null,
              storage_bytes: this.sql.databaseSize,
            };
          },
          catch: storageFailure,
        });
        return {
          ...stats,
          next_alarm: yield* alarmIO(() => this.ctx.storage.getAlarm()),
          consecutive_failures: this.failures,
        };
      }),
    );
  }

  retry() {
    return Effect.runPromise(this.#schedule(1));
  }

  #next() {
    const delivery: Delivery = { events: [], identities: [] };
    let through = 0,
      used = 0;
    for (const row of this.sql.exec<Queued>(
      "SELECT * FROM outbox ORDER BY version LIMIT 1000",
    )) {
      if (used + row.size > MAX_BYTES) break;
      used += row.size;
      const data = JSON.parse(row.payload) as Delivery;
      delivery.events.push(...data.events);
      delivery.identities.push(...data.identities);
      through = row.version;
    }
    return { delivery, through };
  }

  readonly #flush = Effect.fn("Journal.flush")({ self: this }, function* () {
    const { delivery, through } = yield* Effect.try({
      try: () => this.#next(),
      catch: storageFailure,
    });
    if (through) {
      // Send immutable identity snapshots first. A failed acknowledgement
      // can replay a batch, keyed by UUID and ingest_version.
      if (delivery.identities.length)
        yield* send("identities", this.env.IDENTITIES, delivery.identities);
      if (delivery.events.length)
        yield* send("events", this.env.EVENTS, delivery.events);
      yield* Effect.try({
        try: () =>
          this.ctx.storage.transactionSync(() => {
            this.sql.exec("DELETE FROM outbox WHERE version<=?", through);
            this.sql.exec(
              "INSERT OR REPLACE INTO checkpoint(id,version,delivered_at) VALUES(1,?,?)",
              through,
              Date.now(),
            );
          }),
        catch: storageFailure,
      });
    }
    yield* alarmIO(() => {
      const pruning = prune(this.sql, Date.now());
      // No yields between checking for new rows and scheduling the wakeup.
      const pending = this.sql
        .exec("SELECT 1 FROM outbox LIMIT 1")
        .toArray().length;
      return pending || pruning
        ? this.ctx.storage.setAlarm(Date.now() + (pending ? 25 : 1000))
        : this.ctx.storage.deleteAlarm();
    });
    this.failures = 0;
  });

  alarm() {
    // Keep the retry durable. An isolate can disappear before an in-memory
    // schedule runs, so the watchdog must precede every pipeline send.
    return Effect.runPromise(
      this.#schedule(120_000).pipe(
        Effect.andThen(
          this.#flush().pipe(
            Effect.catchTag("JournalFailure", (error) => {
              this.failures++;
              const retryMs = Math.min(
                300_000,
                1000 * 2 ** Math.min(this.failures, 9),
              );
              return Effect.logError("Waymark delivery failed").pipe(
                Effect.annotateLogs({ operation: error.operation, retryMs }),
                Effect.andThen(this.#schedule(retryMs)),
              );
            }),
          ),
        ),
      ),
    );
  }
}
