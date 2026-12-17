// Rules for a person's traits. The object that holds one user's traits and the
// fold that builds every profile in Iceberg both apply changes through here.

// Per-key clocks prevent an offline device from overwriting a newer trait.
// Null is a legitimate value. Unsets need an explicit tombstone.
export type Cell = {
  at: number;
  version: number;
  op: "set" | "once" | "unset";
  value?: unknown;
};
export type Traits = Map<string, Cell>;

// Names the object that holds one user's traits. A control character cannot
// appear in a project or a validated ID.
export const profileName = (project: string, id: string) =>
  project + "\u001f" + id;

export interface TraitChange {
  set: Record<string, unknown>;
  setOnce: Record<string, unknown>;
  unset: string[];
}

export const MAX_PROFILE_BYTES = 128 * 1024;
const text = new TextEncoder();
export const oversized = (traits: Traits) =>
  text.encode(JSON.stringify([...traits])).length > MAX_PROFILE_BYTES;

// "Once" means first accepted, even if an older client event arrives later.
// During a merge, two independent profiles may both have initialized the key.
// Their versions still tell us which was accepted first.
export function assign(traits: Traits, key: string, cell: Cell) {
  const prev = traits.get(key);
  if (prev) {
    if (cell.op === "once" && prev.op !== "unset") {
      if (prev.op !== "once" || cell.version >= prev.version) return;
    } else if (
      cell.at < prev.at ||
      (cell.at === prev.at && cell.version < prev.version)
    ) {
      return;
    }
  }
  traits.set(key, cell);
}

export function properties(traits: Traits): Record<string, unknown> {
  return Object.fromEntries(
    [...traits]
      .filter(([, cell]) => cell.op !== "unset")
      .map(([key, cell]) => [key, cell.value]),
  );
}

// Page and device keys that SDKs attach to every event. A new value is stored
// when something else on the event is worth storing, never for its own sake.
// This is the list PostHog's own person writer uses.
const quiet = new Set([
  "$current_url",
  "$pathname",
  "$referring_domain",
  "$referrer",
  "$screen_height",
  "$screen_width",
  "$viewport_height",
  "$viewport_width",
  "$browser",
  "$browser_version",
  "$device_type",
  "$raw_user_agent",
  "$os",
  "$os_name",
  "$os_version",
  "$geoip_postal_code",
  "$geoip_time_zone",
  "$geoip_latitude",
  "$geoip_longitude",
  "$geoip_accuracy_radius",
  "$geoip_subdivision_1_code",
  "$geoip_subdivision_1_name",
  "$geoip_subdivision_2_code",
  "$geoip_subdivision_2_name",
  "$geoip_subdivision_3_code",
  "$geoip_subdivision_3_name",
  "$geoip_city_confidence",
  "$geoip_country_confidence",
  "$geoip_postal_code_confidence",
  "$geoip_subdivision_1_confidence",
  "$geoip_subdivision_2_confidence",
]);

// What an event changes, given what is already stored. Most events repeat the
// values of the one before and change nothing. An event that exists to change
// the profile (`explicit`) writes any difference, quiet keys included.
export function difference(
  traits: Traits,
  change: TraitChange & { at: number; explicit: boolean },
): { traits: Traits; change: TraitChange } | undefined {
  const next: Traits = new Map(traits);
  const kept: TraitChange = { set: {}, setOnce: {}, unset: [] };
  let worthwhile = false;
  let version = 1;
  for (const cell of traits.values())
    if (cell.version >= version) version = cell.version + 1;
  const put = (key: string, op: Cell["op"], value?: unknown) => {
    const prev = next.get(key);
    const stored = prev && prev.op !== "unset";
    if (op === "unset") {
      // A tombstone for a key nobody has stored is not worth a write.
      if (prev?.op === "unset" || (!prev && !change.explicit)) return false;
    } else if (stored && JSON.stringify(prev.value) === JSON.stringify(value)) {
      return false;
    }
    const cell: Cell =
      op === "unset"
        ? { at: change.at, version, op }
        : { at: change.at, version, op, value };
    assign(next, key, cell);
    if (next.get(key) !== cell) return false;
    worthwhile ||=
      change.explicit ||
      op === "unset" ||
      !quiet.has(key) ||
      (op === "set" && !stored);
    return true;
  };
  for (const [key, value] of Object.entries(change.setOnce))
    if (put(key, "once", value)) kept.setOnce[key] = value;
  for (const [key, value] of Object.entries(change.set))
    if (put(key, "set", value)) kept.set[key] = value;
  for (const key of change.unset) if (put(key, "unset")) kept.unset.push(key);
  return worthwhile ? { traits: next, change: kept } : undefined;
}
