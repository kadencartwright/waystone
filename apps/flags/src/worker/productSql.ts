import { eventFields, factFields } from "@waystone/protocol/contract"

// Adapt the existing Studio relation compiler only for the application's own
// catalog. External, operator-configured catalogs retain their physical layout.
const changes = "FROM product.changes_v1 WHERE tenant_id=project_id"
const ids = `SELECT project_id,logical_id AS fact_id,distinct_id,coalesce(person_id,distinct_id) AS person_id,
  true AS is_identified,at_ms AS occurred_at_ms,at_ms AS received_at_ms,seq AS version,kind,
  coalesce(payload_json,'{}') AS properties_json ${changes}`
const fields = Object.entries(factFields)
  .map(
    ([name, type]) =>
      `json_get_${type === "int64" ? "int" : type === "float64" ? "float" : "str"}(payload_json,'${name}') AS "${name}"`,
  )
  .join(",")
const relations: Record<string, string> = {
  events: `(SELECT ${Object.keys(eventFields)
    .map((k) => (["session_id", "device_id"].includes(k) ? `coalesce(${k},'') AS ${k}` : k))
    .join(",")},__ingest_ts FROM product.events_v1 WHERE tenant_id=project_id)`,
  identities: `(${ids} AND kind IN ('profile','link'))`,
  links: `(${ids} AND kind='link')`,
  denials: `(SELECT project_id,distinct_id,denied,version AS revision,at_ms,
    CASE WHEN denial_reason='erase' THEN 'erasure' ELSE 'consent' END AS reason
    ${changes} AND kind='denial')`,
  facts: `(SELECT ${fields} ${changes} AND kind='fact')`,
  repeats: `(SELECT project_id, 'event' AS kind, version AS batch, at_ms AS through_ms, repeat_source AS source, repeat_uuid AS uuid
    ${changes} AND kind='repeat')`,
  datasets: "product.datasets_v1",
}
export function productSql(sql: string) {
  return sql.replace(/'(?:''|[^'])*'|"(?:""|[^"])*"|\bwaymark\.(\w+)/g, (token, table) =>
    Object.hasOwn(relations, table) ? relations[table] : token,
  )
}
