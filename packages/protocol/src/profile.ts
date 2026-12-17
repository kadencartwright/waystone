// The traits of one distinct ID, in an object nobody else shares. Capture calls
// it once per request for each ID that sent traits.
//
// The object decides what changed. It then copies the traits to D1, which keeps
// a replica on each continent, and flag checks read that copy. Anything across
// users is a question for Iceberg, which gets a row for every change reported.
import { DurableObject } from "cloudflare:workers";
import {
  difference,
  oversized,
  properties,
  type Cell,
  type TraitChange,
  type Traits,
} from "./traits.ts";

export interface Change extends TraitChange {
  id: string;
  seq: number;
  event: string;
  identified: boolean;
  at: number;
  explicit: boolean;
}
export type Reported = Omit<Change, "explicit">;
export interface Applied {
  // What really changed, plus earlier changes nobody has confirmed.
  changes: Reported[];
  // Changes that would push the profile over its size limit.
  refused: string[];
}

interface Held {
  // Counts the changes, so D1 never replaces newer traits with older ones.
  version: number;
  at: number;
  traits: [string, Cell][];
}

// How long capture waits for D1. The alarm finishes a copy that takes longer.
const PATIENCE = 2_000;
const RETRY = 10_000;
const HOUR = 3_600_000;

export class Profile extends DurableObject<{ DB: D1Database }> {
  readonly #kv = this.ctx.storage.kv;
  #copying: Promise<void> = Promise.resolve();
  #copied = 0;

  #held() {
    return this.#kv.get<Held>("profile");
  }

  async apply(changes: Change[]): Promise<Applied> {
    const unsent = this.#kv.get<Reported[]>("unsent") ?? [];
    const refused: string[] = [];
    // An erased profile stays empty, whatever a request already in flight says.
    if (this.#kv.get("erased")) return { changes: [], refused };
    const held = this.#held();
    let traits: Traits = new Map(held?.traits);
    let written = false;
    for (const { explicit, ...change } of changes) {
      // A retry. The first attempt's comparison is the one that counts.
      if (unsent.some((prior) => prior.id === change.id)) continue;
      const result = difference(traits, { ...change, explicit });
      if (!result) continue;
      if (oversized(result.traits)) {
        refused.push(change.id);
        continue;
      }
      traits = result.traits;
      unsent.push({ ...change, ...result.change });
      written = true;
    }
    if (written) {
      const now = Date.now();
      this.ctx.storage.transactionSync(() => {
        this.#kv.put<Held>("profile", {
          version: (held?.version ?? 0) + 1,
          at: now,
          traits: [...traits],
        });
        this.#kv.put("unsent", unsent);
      });
      // Nothing awaits between these writes, so they commit together. While D1
      // is behind there is always an alarm.
      void this.ctx.storage.setAlarm(now + RETRY);
      await this.#patiently(this.#copy());
    }
    return { changes: unsent, refused };
  }

  // The rows are in the stream. Until this arrives every call reports them
  // again, and the fold drops the copies.
  confirm(ids: string[]) {
    const unsent = this.#kv.get<Reported[]>("unsent") ?? [];
    const left = unsent.filter((change) => !ids.includes(change.id));
    if (left.length === unsent.length) return;
    if (left.length) this.#kv.put("unsent", left);
    else this.#kv.delete("unsent");
  }

  // The object's own answer, for checking the copy. Reading an ID that never
  // had traits must not create storage for it.
  read(): Record<string, unknown> {
    return properties(new Map(this.#held()?.traits));
  }

  // Fails unless D1 has forgotten the traits too. The caller retries.
  async erase() {
    this.ctx.storage.transactionSync(() => {
      this.#kv.delete("profile");
      this.#kv.delete("unsent");
      this.#kv.put("erased", Date.now());
    });
    // Deletes again later, in case a copy sent before a restart lands after
    // this one.
    void this.ctx.storage.setAlarm(Date.now() + RETRY);
    await this.#copy();
  }

  override async alarm() {
    try {
      await this.#copy();
    } catch {
      // Wait about as long as D1 has been behind already. Many objects retry
      // at once after an outage or an import, so spread them out.
      const since = this.#held()?.at ?? this.#kv.get<number>("erased") ?? 0;
      const behind = Math.min(Math.max(Date.now() - since, RETRY), HOUR);
      await this.ctx.storage.setAlarm(
        Date.now() + behind * (0.5 + Math.random()),
      );
    }
  }

  // One at a time, so an erasure waits for the copy before it.
  #copy() {
    this.#copying = this.#copying.catch(() => {}).then(() => this.#write());
    return this.#copying;
  }

  async #write() {
    const object = this.ctx.id.toString();
    const held = this.#held();
    if (!held) {
      await this.env.DB.prepare("DELETE FROM profiles WHERE object=?")
        .bind(object)
        .run();
      return;
    }
    if (held.version !== this.#copied) {
      await this.env.DB.prepare(
        `INSERT INTO profiles(object,version,traits) VALUES(?,?,?)
         ON CONFLICT(object) DO UPDATE SET version=excluded.version, traits=excluded.traits
         WHERE excluded.version>profiles.version`,
      )
        .bind(
          object,
          held.version,
          JSON.stringify(properties(new Map(held.traits))),
        )
        .run();
      this.#copied = held.version;
    }
    // A change that arrived meanwhile still needs its alarm.
    if (this.#held()?.version === held.version)
      await this.ctx.storage.deleteAlarm();
  }

  async #patiently(work: Promise<void>) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const enough = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, PATIENCE);
    });
    await Promise.race([work.catch(() => {}), enough]);
    clearTimeout(timer);
  }
}
