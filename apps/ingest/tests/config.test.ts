import assert from "node:assert/strict";
import test from "node:test";
import { parseProjects } from "../src/config.ts";
const project = { id: "one", key: "phc_write_token", adminKey: "x".repeat(40) };
test("project routing rejects ambiguous or insecure configuration without reflecting secrets", () => {
  assert.deepEqual(parseProjects(JSON.stringify([project])), [project]);
  for (const projects of [
    [],
    [project, { ...project, id: "two" }],
    [project, { id: "two", key: project.adminKey }],
    [project, { id: "one", key: "a-different-token" }],
    [{ ...project, adminKey: "tiny" }],
    [{ ...project, bridgeKey: "tiny" }],
    [{ ...project, bridgeKey: project.adminKey }],
    [
      project,
      { id: "two", key: "another-public-key", bridgeKey: project.adminKey },
    ],
    [{ ...project, adminKey: undefined, requireSignedIdentity: true }],
    [{ ...project, origins: ["https://demo.test/private"] }],
    [{ ...project, requireSignIdentity: true }],
    // The bridge and the fold accept only lowercase project IDs.
    [{ ...project, id: "Prod_1" }],
  ])
    assert.throws(
      () => parseProjects(JSON.stringify(projects)),
      /^Error: Invalid PROJECTS configuration$/,
    );
});
