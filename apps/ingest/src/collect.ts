// Accepting a request of validated events. Rows go straight to the streams.
// Nothing is looked up per event: the only state consulted is the project's
// opt-out list, cached for a minute, and the object of each user who sent
// traits. Duplicates are dropped and people resolved when the data is read.
import {
  validateCapture,
  type Capture,
  type EventRow,
  type IdentityFact,
} from "@waystone/protocol/contract";
import type { Applied, Change } from "@waystone/protocol/profile";
import { profileName } from "@waystone/protocol/traits";
import type { Denials } from "./control.ts";
import { factId, linkFact, traitFact } from "./fold.ts";

export interface Streams {
  EVENTS: { send(rows: EventRow[]): Promise<void> };
  IDENTITY_FACTS: { send(rows: IdentityFact[]): Promise<void> };
  PROFILES: {
    getByName(name: string): {
      apply(changes: Change[]): Promise<Applied>;
      confirm(ids: string[]): Promise<void>;
      erase(): Promise<void>;
    };
  };
  CONTROL: {
    getByName(name: string): {
      denials(project: string, known?: number): Promise<Denials | null>;
    };
  };
}

export class Suppressed extends Error {}

export const changesProfile = (e: Capture) =>
  e.event === "$identify" || e.event === "$create_alias" || sendsTraits(e);
const sendsTraits = (e: Capture) =>
  e.unset.length > 0 ||
  Object.keys(e.set).length > 0 ||
  Object.keys(e.setOnce).length > 0;

type List = {
  at: number;
  revision: number;
  consent: Set<string>;
  erased: Set<string>;
};
const MINUTE = 60_000;
const lists = new Map<string, List>();
export const forget = (project: string) => lists.delete(project);

async function denials(env: Streams, project: string): Promise<List> {
  const known = lists.get(project);
  const now = Date.now();
  if (known && now - known.at < MINUTE) return known;
  try {
    const fresh = await env.CONTROL.getByName(project).denials(
      project,
      known?.revision,
    );
    const list = fresh
      ? {
          at: now,
          revision: fresh.revision,
          consent: new Set(fresh.consent),
          erased: new Set(fresh.erased),
        }
      : { ...known!, at: now };
    lists.set(project, list);
    return list;
  } catch (error) {
    // An old list still blocks almost everyone, and queries hide the rest.
    // Without any list there is nothing to check against, so accept nothing.
    if (!known) throw error;
    return known;
  }
}

function blocked(e: Capture, list: List) {
  // Bridged captures were checked in D1 at acceptance. A later withdrawal
  // cannot invalidate a previously accepted delivery, but erasure still does.
  const direct =
    e.provenance?.source !== "browser" && e.provenance?.source !== "server";
  return [e.distinctId, e.anonymousId, e.alias].some(
    (id) =>
      id !== undefined &&
      (list.erased.has(id) || (direct && list.consent.has(id))),
  );
}

export async function collect(
  env: Streams,
  background: { waitUntil(work: Promise<unknown>): void },
  project: string,
  events: Capture[],
  now: number,
  trusted: boolean,
): Promise<{ refused: string[] }> {
  const list = await denials(env, project);
  if (events.some((e) => blocked(e, list))) throw new Suppressed();

  const facts: IdentityFact[] = [];
  const changes = new Map<string, Change[]>();
  const uuids = new Map<string, string>();
  events.forEach((e, seq) => {
    if (!trusted || e.provenance?.source === "browser" || !e.processProfile)
      return;
    const link = linkFact(e, project, seq, now);
    if (link) facts.push(link);
    if (!sendsTraits(e)) return;
    const id = factId(e);
    uuids.set(id, e.uuid);
    const change: Change = {
      id,
      seq,
      event: e.event,
      identified: e.identified,
      at: e.timestamp,
      set: e.set,
      setOnce: e.setOnce,
      unset: e.unset,
      explicit: !!link || e.event === "$set",
    };
    const own = changes.get(e.distinctId);
    if (own) own.push(change);
    else changes.set(e.distinctId, [change]);
  });

  // One call per user, however many of their events are in the request.
  const refused: string[] = [];
  const reported: { id: string; changes: string[] }[] = [];
  const users = [...changes];
  for (let at = 0; at < users.length; at += 32)
    await Promise.all(
      users.slice(at, at + 32).map(async ([id, sent]) => {
        const profile = env.PROFILES.getByName(profileName(project, id));
        const applied = await profile.apply(sent);
        for (const change of applied.changes)
          facts.push(traitFact(change, id, project, now));
        for (const change of applied.refused)
          refused.push(uuids.get(change) ?? change);
        if (applied.changes.length)
          reported.push({ id, changes: applied.changes.map((c) => c.id) });
      }),
    );

  const text = (e: Capture, name: string) =>
    typeof e.properties[name] === "string" ? String(e.properties[name]) : "";
  const rows = events.map((e): EventRow => ({
    project_id: project,
    source: e.provenance?.source ?? "public",
    subject: e.provenance?.subject ?? "",
    uuid: e.uuid,
    event: e.event,
    distinct_id: e.distinctId,
    is_identified: e.identified,
    session_id: text(e, "$session_id"),
    device_id: text(e, "$device_id"),
    occurred_at_ms: e.timestamp,
    received_at_ms: now,
    properties_json: JSON.stringify(e.properties),
  }));
  validateCapture(rows, facts);
  // If either send fails the client retries the request. Both tables drop
  // the copies by ID.
  if (facts.length) await env.IDENTITY_FACTS.send(facts);
  await env.EVENTS.send(rows);
  for (const { id, changes } of reported)
    background.waitUntil(
      // A lost confirmation means one repeated row on the user's next visit.
      env.PROFILES.getByName(profileName(project, id))
        .confirm(changes)
        .catch(() => {}),
    );
  return { refused };
}
