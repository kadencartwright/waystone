export type Principal<N extends string> = string & { readonly namespace: N };
export function namespaces<const N extends string[]>(...names: N) {
  return Object.fromEntries(
    names.map((name) => {
      if (!/^[a-z][a-z0-9_]*$/i.test(name)) throw new Error("Invalid namespace");
      return [
        name,
        (value: string) => {
          if (!value || value.length > 256) throw new Error("Invalid identity");
          return name + ":" + value;
        },
      ];
    }),
  ) as { [K in N[number]]: (value: string) => Principal<K> };
}
export const Identity = { namespaces };
export type Cell = { at: number; version: number; op: "once" | "unset" | "set"; value?: unknown };
export type Traits = Map<string, Cell>;
export function reduceTraits(current: Traits, updates: Iterable<[string, Cell]>): Traits {
  const next = new Map(current);
  for (const [key, cell] of updates) {
    const prev = next.get(key);
    if (prev) {
      if (cell.op === "once" && prev.op !== "unset") {
        if (prev.op !== "once" || cell.version >= prev.version) continue;
      } else if (cell.at < prev.at || (cell.at === prev.at && cell.version <= prev.version))
        continue;
    }
    next.set(key, cell);
  }
  if (new TextEncoder().encode(JSON.stringify([...next])).length > 131072)
    throw new RangeError("Profile exceeds 128 KiB");
  return next;
}
/** Fold verified member → owner edges in server sequence order. A component can have only one owner. */
export function foldLinks(edges: readonly { member: string; owner: string; seq: number }[]) {
  const owners = new Map<string, string>();
  for (const { member, owner } of [...edges].sort(
    (a, b) => a.seq - b.seq || a.member.localeCompare(b.member) || a.owner.localeCompare(b.owner),
  )) {
    if ((owners.get(owner) ?? owner) !== owner || (owners.get(member) ?? owner) !== owner)
      throw new Error("Conflicting identity");
    if (!owners.has(member) && [...owners.values()].filter((v) => v === owner).length >= 513)
      throw new RangeError("Component exceeds 512 links");
    owners.set(owner, owner);
    owners.set(member, owner);
  }
  return owners;
}
