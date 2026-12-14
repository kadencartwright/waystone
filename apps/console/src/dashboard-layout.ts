import { Semaphore } from "effect"
import type { Dashboard, Result, Tile } from "@waystone/core/studio"

// A layout's identifiers need only be unique within that layout. Determinism
// keeps replaying editor messages independent of clocks and random sources.
export function newId(items: readonly { id?: string }[]) {
  const used = new Set(items.map(({ id }) => id))
  let n = items.length
  while (used.has("d_" + n)) n++
  return "d_" + n
}
export const isReport = (item: Tile) => item.kind !== "text" && item.kind !== "image"
export const tileTitle = (item: Tile) =>
  item.title ||
  (item.kind === "experiments"
    ? "Experiments"
    : item.kind === "text"
      ? "Note"
      : item.kind === "image"
        ? "Image"
        : item.name)
export function move<T>(items: T[], from: number, to: number) {
  const next = items.slice()
  next.splice(to, 0, ...next.splice(from, 1))
  return next
}

export function groupTiles(board: Dashboard, search: string) {
  const groups = [{ id: "", title: "Overview", collapsed: false }, ...(board.groups ?? [])]
  const indices = new Map(groups.map((group) => [group.id, [] as number[]]))
  const query = search.toLowerCase().trim()
  board.tiles.forEach((tile, index) => {
    if ([tileTitle(tile), tile.name, tile.text].some((v) => v?.toLowerCase().includes(query))) {
      const group = indices.get(tile.group ?? "") ?? indices.get("")!
      group.push(index)
    }
  })
  return groups
    .map((group) => ({ ...group, indices: indices.get(group.id)! }))
    .filter((group) => group.indices.length)
}

// One semaphore per board, shared across scroll batches, tab arrivals and retries.
export const reportLimit = Semaphore.make(4)
export function requestedReports(indices: readonly number[], arrived: readonly number[], all: boolean) {
  const visible = new Set(arrived)
  return [
    ...indices.filter((i) => visible.has(i)),
    ...(all || indices.length <= 12 ? indices.filter((i) => !visible.has(i)) : []),
  ]
}

export function reportCSV(result: Result) {
  const cell = (value: string | number | null) => {
    const safe =
      typeof value === "string" && /^\s*[=+@-]|^[\t\r\n]/.test(value) ? "'" + value : String(value ?? "")
    return '"' + safe.replaceAll('"', '""') + '"'
  }
  return [result.columns, ...result.rows.map((row) => result.columns.map((key) => row[key]))]
    .map((row) => row.map(cell).join(","))
    .join("\r\n")
}
