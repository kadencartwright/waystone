import { Effect } from "effect"
import type { Dashboard, Result, Tile } from "../core/studio"

export const newId = () => "d_" + crypto.randomUUID().replaceAll("-", "")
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

// Schedule only reports in open sections or the selected tab. Check visibility again on
// each completion so jumping to the end of a large board reprioritizes pending work.
export const runReports = Effect.fn("Dashboard.runReports")(function* (
  indices: readonly number[],
  visible: (index: number) => boolean,
  run: (index: number) => Effect.Effect<void>,
) {
  const pending = indices.slice()
  yield* Effect.forEach(
    indices,
    () =>
      Effect.suspend(() => {
        const next = Math.max(0, pending.findIndex(visible))
        return run(pending.splice(next, 1)[0])
      }),
    { concurrency: 4, discard: true },
  )
})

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

export function download(filename: string, data: Blob) {
  const link = document.createElement("a")
  link.href = URL.createObjectURL(data)
  link.download = filename
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 60000)
}
