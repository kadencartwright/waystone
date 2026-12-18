// Stands in for the Iceberg tables and for Basin SQL.
import { DatabaseSync } from "node:sqlite";
import {
  denialFields,
  eventFields,
  factFields,
  identityFactFields,
  identityFields,
  linkFields,
  repeatFields,
} from "@waystone/protocol/contract";
import { table } from "@waystone/protocol/testing/lake";

export const schemas = {
  events: eventFields,
  identity_facts: identityFactFields,
  identities: identityFields,
  links: linkFields,
  denials: denialFields,
  repeats: repeatFields,
  facts: factFields,
};

export function lake() {
  const db = new DatabaseSync(":memory:");
  db.exec("ATTACH ':memory:' AS waymark");
  const add = Object.fromEntries(
    Object.entries(schemas).map(([name, fields]) => [
      name,
      table(db, name, fields),
    ]),
  ) as Record<keyof typeof schemas, ReturnType<typeof table>>;
  const queries: string[] = [];
  return {
    db,
    add,
    queries,
    async query(sql: string) {
      queries.push(sql);
      return db.prepare(sql).all() as Record<string, unknown>[];
    },
    close: () => db.close(),
  };
}
