import { describe, expect, it } from "vitest"
import type { Dashboard, Tile } from "../src/core/studio"
import { groupTiles, move, reportCSV, runReports } from "../src/console/dashboard-layout"

describe("dashboard view", () => {
  it("retains source positions across groups, filtering, and keyboard moves", () => {
    const tile: Tile = { name: "play", title: "Listeners", version: 1, chart: "line", values: {} }
    const board: Dashboard = {
      name: "activity",
      title: "Activity",
      groups: [
        { id: "history", title: "History", collapsed: true },
        { id: "later", title: "Later" },
      ],
      tiles: [
        { ...tile, id: "a", group: "history" },
        { ...tile, id: "b", kind: "text", title: "Notes", text: "New checkout launched" },
        { ...tile, id: "c", group: "history" },
      ],
    }
    expect(groupTiles(board, "").map((g) => g.indices)).toEqual([[1], [0, 2]])
    expect(groupTiles(board, "CHECKOUT")[0].indices).toEqual([1])
    expect(move(board.tiles, 0, 2).map((t) => t.id)).toEqual(["b", "c", "a"])
    expect(board.tiles[0].id).toBe("a")
  })
  it("prioritizes visible reports on each round and limits parallel work to four", async () => {
    const controller = new AbortController()
    const started: number[] = []
    let active = 0
    let peak = 0
    let visible = 92
    await runReports(
      Array.from({ length: 100 }, (_, i) => i),
      (i) => i === visible,
      async (i) => {
        started.push(i)
        peak = Math.max(peak, ++active)
        await Promise.resolve()
        visible = 99
        --active
      },
      controller.signal,
    )
    expect(peak).toBe(4)
    expect(started.slice(0, 5)).toEqual([92, 0, 1, 2, 99])
    expect(new Set(started).size).toBe(100)
  })
  it("stops launching requests on navigation or a filter change", async () => {
    const controller = new AbortController()
    const started: number[] = []
    await runReports(
      [0, 1, 2, 3, 4, 5],
      () => true,
      async (i) => {
        started.push(i)
        controller.abort()
      },
      controller.signal,
    )
    expect(started).toEqual([0])
  })
  it("quotes CSV headers and rows, preserving numbers and escaping spreadsheet formulas", () => {
    expect(
      reportCSV({
        columns: ["city", "amount", "tag"],
        rows: [
          { city: '"NY", USA', amount: -4, tag: "=HYPERLINK()" },
          { city: "St. Paul\nMN", amount: null, tag: "  +1" },
        ],
        truncated: false,
        cached: false,
        dataAt: 1,
        executedAt: 1,
      }),
    ).toEqual('"city","amount","tag"\r\n"""NY"", USA","-4","\'=HYPERLINK()"\r\n"St. Paul\nMN","","\'  +1"')
  })
})
