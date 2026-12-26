import type { Dashboard, Tile, Values } from "./studio.ts"
import { check, object, validateValues, identifier } from "./studioSql.ts"
export function resolve(board: Dashboard, tile: Tile, choices: Values, isAdmin: boolean) {
  check(object(choices), "Provide variable values")
  const variables = board.variables ?? []
  for (const [key, value] of Object.entries(choices)) {
    const v = variables.find((x) => x.key === key)
    check(v && (isAdmin || v.options?.length), "Variable unavailable", 403)
    validateValues({ [key]: v.type }, { [key]: value })
    check(!v.options?.length || v.options.some((o) => o.value === value), "Choose an available option")
  }
  const values = { ...tile.values }
  for (const [param, key] of Object.entries(tile.bindings ?? {})) {
    identifier(param)
    const v = variables.find((x) => x.key === key)
    check(v && Object.hasOwn(values, param), "Check the dashboard variable bindings")
    const value = choices[key] ?? v.default
    check(value !== null, "Set a default")
    const option = v.options?.find((o) => o.value === value)
    values[param] = option?.values?.[param] ?? value
  }
  return values
}
