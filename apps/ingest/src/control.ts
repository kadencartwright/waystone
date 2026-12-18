// Everything about a project that must be consistent and is rarely touched:
// who has opted out or been erased, and how far the hourly jobs have got.
// No event passes through here. Capture reads the opt-out list at most once a
// minute per isolate.
import { DurableObject } from "cloudflare:workers";
import type { Pipeline } from "cloudflare:pipelines";
import type {
  DenialRow,
  IdentityRow,
  LinkRow,
  RepeatRow,
} from "@waystone/protocol/contract";
import { basin, type Query, type SqlEnv } from "./basin.ts";
import { foldRun, linksVisible, members, resolve, visible } from "./foldRun.ts";
import { findRepeats, listed } from "./repeats.ts";

export interface ControlEnv extends SqlEnv {
  IDENTITIES: Pipeline<IdentityRow>;
  LINKS: Pipeline<LinkRow>;
  DENIALS: Pipeline<DenialRow>;
  REPEATS: Pipeline<RepeatRow>;
}
export interface Denials {
  revision: number;
  consent: string[];
  erased: string[];
}
export type PrivacyResult =
  { ids: string[] } | { status: number; message: string };
type Run = {
  from: number;
  to: number;
  rows: number;
  links?: number;
  sentAt: number;
  // Facts were left over, so go on as soon as these rows are visible.
  more: boolean;
};
// Repeated events sent to Iceberg, and what to mark once they are visible.
type Listing = {
  batch: number;
  rows: number;
  sentAt: number;
  through?: number;
  more: boolean;
};
type Stream = "IDENTITIES" | "LINKS" | "DENIALS" | "REPEATS";

const MINUTE = 60_000;
const MAX_BYTES = 1_500_000; // A SQLite value holds 2 MB. A send holds 5 MB.
// Past the sink's five-minute roll.
const SETTLE = 6 * MINUTE;
const encoder = new TextEncoder();

export class Control extends DurableObject<ControlEnv> {
  readonly #sql = this.ctx.storage.sql;
  readonly #kv = this.ctx.storage.kv;
  #folding?: Promise<Record<string, unknown>>;
  #listing?: Promise<Record<string, unknown>>;
  #flushing?: Promise<void>;

  constructor(ctx: DurableObjectState, env: ControlEnv) {
    super(ctx, env);
    this.#sql.exec(`CREATE TABLE IF NOT EXISTS consent(
        id TEXT PRIMARY KEY, revision INTEGER NOT NULL, allowed INTEGER NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS erased(
        id TEXT PRIMARY KEY, account TEXT NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS outbox(
        seq INTEGER PRIMARY KEY AUTOINCREMENT, stream TEXT NOT NULL,
        payload TEXT NOT NULL, sent INTEGER NOT NULL DEFAULT 0
      )`);
  }

  // Returns null when the caller's copy is current.
  denials(project: string, known?: number): Denials | null {
    const revision = this.#kv.get<number>("revision") ?? 0;
    if (known === revision) return null;
    const ids = (sql: string) =>
      this.#sql
        .exec<{ id: string }>(sql)
        .toArray()
        .map((row) => row.id);
    return {
      revision,
      consent: ids("SELECT id FROM consent WHERE allowed=0"),
      erased: ids("SELECT id FROM erased"),
    };
  }

  #erased(id: string) {
    return !!this.#sql.exec("SELECT 1 FROM erased WHERE id=?", id).toArray()
      .length;
  }

  #deny(project: string, ids: string[], reason: string, denied: boolean) {
    if (!ids.length) return;
    const revision = (this.#kv.get<number>("revision") ?? 0) + 1;
    this.#kv.put("revision", revision);
    this.#enqueue(
      "DENIALS",
      ids.map((distinct_id) => ({
        project_id: project,
        distinct_id,
        reason,
        denied,
        revision,
        at_ms: Date.now(),
      })),
    );
  }

  // `revision` orders decisions made in D1. It can arrive late or twice.
  async consent(
    project: string,
    id: string,
    allowed: boolean,
    revision: number,
  ): Promise<PrivacyResult> {
    const result = this.ctx.storage.transactionSync((): PrivacyResult => {
      if (this.#erased(id))
        return allowed
          ? { status: 409, message: "Retired identity" }
          : { ids: [id] };
      const prior = this.#sql
        .exec<{ revision: number; allowed: number }>(
          "SELECT revision, allowed FROM consent WHERE id=?",
          id,
        )
        .toArray()[0];
      const same = !!prior && !!prior.allowed === allowed;
      if (prior && prior.revision >= revision)
        return same && prior.revision === revision
          ? { ids: [id] }
          : { status: 409, message: "Superseded consent" };
      this.#sql.exec(
        "INSERT OR REPLACE INTO consent(id, revision, allowed) VALUES (?,?,?)",
        id,
        revision,
        Number(allowed),
      );
      // Allowing someone who never opted out changes nothing for queries.
      if (prior ? !same : !allowed)
        this.#deny(project, [id], "consent", !allowed);
      return { ids: [id] };
    });
    if ("ids" in result) await this.#deliver();
    return result;
  }

  async erase(
    project: string,
    id: string,
    op: "prepare" | "purge",
  ): Promise<PrivacyResult> {
    const known = this.#sql
      .exec<{ id: string }>(
        "SELECT id FROM erased WHERE account=? ORDER BY id",
        id,
      )
      .toArray()
      .map((row) => row.id);
    const all = (ids: string[]) => [
      id,
      ...[...new Set(ids)].filter((member) => member !== id).sort(),
    ];
    if (op === "purge")
      return known.includes(id)
        ? { ids: all(known) }
        : { status: 409, message: "Prepare erasure first" };
    const query = this.#query();
    if (!query) return { status: 503, message: "Basin SQL is not configured" };
    const { linkedTo, ids } = await members(query, project, id);
    // A retired device ID is not sufficient authority to delete its owner.
    if (linkedTo)
      return { status: 409, message: "Use the canonical account ID" };
    // A retry after a lost response covers at least the same devices.
    const every = all([...known, ...ids]);
    this.ctx.storage.transactionSync(() => {
      const added = every.filter((member) => !this.#erased(member));
      for (const member of added) {
        this.#sql.exec("DELETE FROM consent WHERE id=?", member);
        this.#sql.exec(
          "INSERT INTO erased(id, account) VALUES (?,?)",
          member,
          id,
        );
      }
      this.#deny(project, added, "erasure", true);
    });
    await this.#deliver();
    return { ids: every };
  }

  async resolve(project: string, id: string) {
    const query = this.#query();
    if (!query) throw new Error("Basin SQL is not configured");
    const person = await resolve(query, project, id);
    // Iceberg still holds the rows of an erased account.
    if (!this.#erased(person.person_id)) return person;
    return {
      distinct_id: id,
      person_id: id,
      is_identified: false,
      properties: {},
    };
  }

  status() {
    const count = (sql: string) => this.#sql.exec<{ n: number }>(sql).one().n;
    return {
      opted_out: count("SELECT COUNT(*) AS n FROM consent WHERE allowed=0"),
      erased: count("SELECT COUNT(*) AS n FROM erased"),
      unsent: count("SELECT COUNT(*) AS n FROM outbox WHERE sent=0"),
      // Rows sent to Iceberg that the next run has to see before it starts.
      run: this.#kv.get<Run>("run") ?? null,
      version: this.#kv.get<number>("version") ?? null,
      listing: this.#kv.get<Listing>("listing") ?? null,
      // Reports check only what arrived after this, in milliseconds.
      settled: this.#kv.get<number>("settled") ?? null,
    };
  }

  // Hourly. Each run reads the whole mapping, so the alarm only continues a
  // run that could not take every fact.
  fold(project: string, scheduled = true) {
    if (!this.#kv.get("project")) this.#kv.put("project", project);
    return (this.#folding ??= this.#fold(project, scheduled).finally(() => {
      this.#folding = undefined;
    }));
  }

  async #fold(
    project: string,
    scheduled: boolean,
  ): Promise<Record<string, unknown>> {
    await this.#flush();
    const query = this.#query();
    if (!query) return { state: "unconfigured" };
    const now = Date.now();
    const run = this.#kv.get<Run>("run");
    if (run) {
      // Before its first row arrives a table may not exist to be queried.
      const seen = await visible(query, project, run).catch(() => 0);
      const expectedLinks = run.links ?? 0;
      const seenLinks = expectedLinks
        ? await linksVisible(query, project, run).catch(() => 0)
        : 0;
      if (seen < run.rows || seenLinks < expectedLinks) {
        // Folding now would start from state that is missing this run. If the
        // rows are very late assume they were lost. Copies are harmless.
        const late = now - run.sentAt > 60 * MINUTE;
        if (late)
          console.error({
            event: "fold_rows_missing",
            ...run,
            seen,
            seenLinks,
          });
        this.ctx.storage.transactionSync(() => {
          if (late)
            this.#sql.exec(
              "UPDATE outbox SET sent=0 WHERE stream IN ('IDENTITIES', 'LINKS')",
            );
          this.#kv.put("run", {
            ...run,
            sentAt: late ? now : run.sentAt,
            more: true,
          });
        });
        await this.#flush();
        await this.ctx.storage.setAlarm(now + SETTLE);
        return { state: "waiting", seen, expected: run.rows };
      }
      this.ctx.storage.transactionSync(() => {
        this.#sql.exec(
          "DELETE FROM outbox WHERE stream IN ('IDENTITIES', 'LINKS')",
        );
        this.#kv.delete("run");
        this.#kv.put("started", true);
      });
      if (!scheduled && !run.more) return { state: "settled" };
    }
    if (!this.#kv.get("started")) return this.#start(project, now);
    const { facts, rows, from, to, more } = await foldRun(query, {
      project,
      now,
      version: this.#kv.get<number>("version"),
      erased: new Set(this.denials(project)!.erased),
    });
    if (!facts.length) return { state: "idle" };
    const links: LinkRow[] = rows
      .filter((row) => row.kind === "link")
      .map(({ project_id, distinct_id, person_id, is_identified, version }) => ({
        project_id,
        distinct_id,
        person_id,
        is_identified,
        version,
      }));
    this.ctx.storage.transactionSync(() => {
      this.#enqueue("IDENTITIES", rows);
      this.#enqueue("LINKS", links);
      this.#kv.put("version", to);
      this.#kv.put("run", {
        from,
        to,
        rows: rows.length,
        links: links.length,
        sentAt: now,
        more,
      });
    });
    if (more) await this.ctx.storage.setAlarm(now + SETTLE);
    await this.#flush();
    return { state: "folded", facts: facts.length, rows: rows.length, more };
  }

  // Queries join both tables, and a table nobody has written to may not exist.
  // One inert row in each settles that before the first real run.
  async #start(project: string, now: number) {
    const inert = { project_id: project, distinct_id: "" };
    this.ctx.storage.transactionSync(() => {
      this.#enqueue("DENIALS", [
        { ...inert, reason: "consent", denied: false, revision: 0, at_ms: now },
      ]);
      this.#enqueue("IDENTITIES", [
        {
          ...inert,
          fact_id: "",
          person_id: "",
          is_identified: false,
          occurred_at_ms: now,
          received_at_ms: now,
          version: 0,
          kind: "decision",
          properties_json: "{}",
          traits_json: "[]",
          status: "unchanged",
        },
      ]);
      this.#enqueue("LINKS", [
        { ...inert, person_id: "", is_identified: false, version: 0 },
      ]);
      this.#kv.put("run", {
        from: -1,
        to: 0,
        rows: 1,
        links: 1,
        sentAt: now,
        more: true,
      });
    });
    await this.ctx.storage.setAlarm(now + SETTLE);
    await this.#flush();
    return { state: "started" };
  }

  // Hourly, like the fold but independent of it. Lists the events that were
  // stored twice. Until a mark says the list is complete up to some time,
  // reports compare everything themselves, so a delay here costs only speed.
  list(project: string, scheduled = true) {
    if (!this.#kv.get("project")) this.#kv.put("project", project);
    return (this.#listing ??= this.#list(project, scheduled).finally(() => {
      this.#listing = undefined;
    }));
  }

  async #list(
    project: string,
    scheduled: boolean,
  ): Promise<Record<string, unknown>> {
    await this.#flush();
    const query = this.#query();
    if (!query) return { state: "unconfigured" };
    const now = Date.now();
    const sent = this.#kv.get<Listing>("listing");
    if (sent) {
      const seen = await listed(query, project, sent.batch).catch(() => 0);
      if (seen < sent.rows) {
        const late = now - sent.sentAt > 60 * MINUTE;
        if (late) console.error({ event: "repeats_missing", ...sent, seen });
        this.ctx.storage.transactionSync(() => {
          if (late)
            this.#sql.exec("UPDATE outbox SET sent=0 WHERE stream='REPEATS'");
          this.#kv.put("listing", {
            ...sent,
            sentAt: late ? now : sent.sentAt,
            more: true,
          });
        });
        await this.#flush();
        await this.ctx.storage.setAlarm(now + SETTLE);
        return { state: "waiting", seen, expected: sent.rows };
      }
      this.ctx.storage.transactionSync(() => {
        this.#kv.delete("listing");
        if (sent.through !== undefined) this.#settle(project, sent.through);
        else this.#forget();
      });
      await this.#flush();
      if (!scheduled && !sent.more) return { state: "settled" };
    }
    if (this.#kv.get("batch") === undefined) {
      // The search reads the list, and a table nobody has written to may not
      // exist. A mark at the beginning of time creates it.
      this.ctx.storage.transactionSync(() => {
        const batch = this.#append(project, "mark", [{ source: "", uuid: "" }]);
        this.#kv.put("listing", { batch, rows: 1, sentAt: now, more: true });
      });
      await this.ctx.storage.setAlarm(now + SETTLE);
      await this.#flush();
      return { state: "started" };
    }
    const found = await findRepeats(query, {
      project,
      after: this.#kv.get<number>("settled"),
      now,
    });
    if (!found) return { state: "idle" };
    const { through, repeats, complete, more } = found;
    const wait = !!repeats.length;
    this.ctx.storage.transactionSync(() => {
      if (wait) {
        const batch = this.#append(project, "event", repeats);
        this.#kv.put("listing", {
          batch,
          rows: repeats.length,
          sentAt: now,
          through: complete ? through : undefined,
          more,
        });
      } else this.#settle(project, through);
    });
    if (wait || more)
      await this.ctx.storage.setAlarm(now + (wait ? SETTLE : MINUTE));
    if (!wait && more) this.#kv.put("behind", true);
    else this.#kv.delete("behind");
    await this.#flush();
    return { state: "listed", repeats: repeats.length, through, more };
  }

  #append(
    project: string,
    kind: "event" | "mark",
    rows: { source: string; uuid: string }[],
    through_ms = 0,
  ) {
    const batch = (this.#kv.get<number>("batch") ?? -1) + 1;
    this.#kv.put("batch", batch);
    this.#enqueue(
      "REPEATS",
      rows.map((row) => ({
        project_id: project,
        kind,
        ...row,
        through_ms,
        batch,
      })),
    );
    return batch;
  }

  #forget() {
    this.#sql.exec("DELETE FROM outbox WHERE stream='REPEATS'");
  }

  // Replaces any earlier mark that has not been sent yet.
  #settle(project: string, through: number) {
    this.#forget();
    this.#kv.put("settled", through);
    this.#append(project, "mark", [{ source: "", uuid: "" }], through);
  }

  async alarm() {
    const project = this.#kv.get<string>("project");
    const work: Promise<unknown>[] = [];
    if (project && this.#kv.get("run")) work.push(this.fold(project, false));
    if (project && (this.#kv.get("listing") || this.#kv.get("behind")))
      work.push(this.list(project, false));
    if (!work.length) work.push(this.#flush());
    // Neither job may stop the other. A failure still makes the alarm retry.
    for (const result of await Promise.allSettled(work))
      if (result.status === "rejected") throw result.reason;
  }

  #query(): Query | undefined {
    return basin(this.env);
  }

  #enqueue(
    stream: Stream,
    rows: (DenialRow | IdentityRow | LinkRow | RepeatRow)[],
  ) {
    let chunk: string[] = [];
    let size = 0;
    const flush = () => {
      if (chunk.length)
        this.#sql.exec(
          "INSERT INTO outbox(stream, payload) VALUES (?,?)",
          stream,
          "[" + chunk.join(",") + "]",
        );
      chunk = [];
      size = 0;
    };
    for (const row of rows) {
      const json = JSON.stringify(row);
      const bytes = encoder.encode(json).length + 1;
      if (size + bytes > MAX_BYTES) flush();
      chunk.push(json);
      size += bytes;
    }
    flush();
  }

  // The decision stands even if the stream is down. The alarm retries.
  async #deliver() {
    await this.ctx.storage.setAlarm(Date.now() + MINUTE);
    await this.#flush().catch(() =>
      console.error({ event: "denials_delivery_failed" }),
    );
  }

  #flush(): Promise<void> {
    return (this.#flushing ??= this.#send().finally(() => {
      this.#flushing = undefined;
    }));
  }

  async #send() {
    for (;;) {
      const next = this.#sql
        .exec<{ seq: number; stream: Stream; payload: string }>(
          "SELECT seq, stream, payload FROM outbox WHERE sent=0 ORDER BY seq LIMIT 1",
        )
        .toArray()[0];
      if (!next) return;
      const rows = JSON.parse(next.payload);
      await this.env[next.stream].send(rows);
      // A run's rows stay until a query has seen them.
      if (next.stream === "DENIALS")
        this.#sql.exec("DELETE FROM outbox WHERE seq=?", next.seq);
      else this.#sql.exec("UPDATE outbox SET sent=1 WHERE seq=?", next.seq);
    }
  }
}
