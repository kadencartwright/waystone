import { Deferred, Effect, Fiber } from "effect"
import { describe, expect, it } from "vitest"
import type { Dashboard, Tile } from "../src/core/studio"
import { groupTiles, move, reportCSV, reportLimit, requestedReports } from "../src/console/dashboard-layout"

const readReports = (indices: number[], read: (i: number) => Effect.Effect<void>) =>
  Effect.gen(function* () {
    const limiter = yield* reportLimit
    yield* Effect.forEach(indices, (i) => limiter.withPermits(1)(read(i)), {
      concurrency: "unbounded",
      discard: true,
    })
  })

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
  it("defers unseen reports, prioritizes arrivals and limits parallel work to four", async () => {
    const started: number[] = []
    let active = 0
    let peak = 0
    const indices = Array.from({ length: 100 }, (_, i) => i)
    expect(requestedReports(indices, [92, 99], false)).toEqual([92, 99])
    expect(requestedReports(indices.slice(0, 10), [], false)).toEqual(indices.slice(0, 10))
    await Effect.runPromise(
      readReports(requestedReports(indices, [92, 99], true), (i) =>
        Effect.gen(function* () {
          started.push(i)
          peak = Math.max(peak, ++active)
          yield* Effect.yieldNow
          --active
        }),
      ),
    )
    expect(peak).toBe(4)
    expect(started.slice(0, 5)).toEqual([92, 99, 0, 1, 2])
    expect(new Set(started).size).toBe(100)
  })
  it("stops launching requests on navigation or a filter change", async () => {
    const started: number[] = []
    const stopped: number[] = []
    await Effect.runPromise(
      Effect.gen(function* () {
        const ready = yield* Deferred.make<void>()
        const fiber = yield* Effect.forkChild(
          readReports([0, 1, 2, 3, 4, 5], (i) =>
            Effect.gen(function* () {
              started.push(i)
              if (started.length === 4) yield* Deferred.succeed(ready, undefined)
              yield* Effect.never
            }).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  stopped.push(i)
                }),
              ),
            ),
          ),
        )
        yield* Deferred.await(ready)
        yield* Fiber.interrupt(fiber)
      }),
    )
    expect(started).toEqual([0, 1, 2, 3])
    expect(stopped.sort()).toEqual(started)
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
