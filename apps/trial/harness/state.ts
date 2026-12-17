import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

// What a later command needs to continue this run, such as reading objects that
// have now been idle for a day.
export type State = {
  // When each idle group was last touched, by its planned idle seconds.
  touched: Record<string, number>
  // Later groups already read. Reading wakes an object, so it happens once.
  read: string[]
  // The clock and the running totals the synthetic rows were made with.
  scale?: { now: number; events: number; identities: number; pending: number }
  // Copies added to those rows, and how far they have been listed.
  repeats?: { copies: number; batch: number; settled?: number }
}

export class RunState {
  readonly #file: string
  readonly value: State
  constructor(directory: string) {
    this.#file = join(directory, "state.json")
    this.value = existsSync(this.#file)
      ? (JSON.parse(readFileSync(this.#file, "utf8")) as State)
      : { touched: {}, read: [] }
  }
  save() {
    writeFileSync(this.#file, JSON.stringify(this.value, null, 2))
  }
}
