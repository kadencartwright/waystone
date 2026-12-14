# Waystone MCP tool plan

**Proposal for discussion.** Waystone currently exposes Studio through HTTP. No MCP server ships in this revision. The first milestone is an agent that can find a dashboard, answer a question using its approved tiles and explain where the answer came from. The [parity matrix](dashboard-parity.md) tracks the separate product work.

## 1. Start with three read tools

Give the assistant a connection to one environment. The server derives its deployment, actor and environment from that connection. Never accept an arbitrary Worker origin, bearer credential, role or customer scope as a tool argument.

| Proposed tool | Input | Output and implementation |
| --- | --- | --- |
| `dashboard_list` | Optional search text, cursor and limit | Permitted dashboard names, titles, versions, visible tile counts and console links. Initially project and paginate the authorized Studio catalog. Add a server-side index for large catalogs. |
| `dashboard_get` | Dashboard name and optional expected version | Current version, ordered tile references, titles, chart types and pinned query revisions. Do not run queries. Expose only approved controls and defaults. Fixed tiles have no overrides today. |
| `dashboard_run` | Dashboard name, required version and explicit tile references | Run only the selected fixed tiles. Return an individually labeled result or failure for each, the versions, data timestamps, completeness and a dashboard link. No persistent edits. |

Use `GET /v1/{env}/studio` for discovery and `POST /v1/{env}/studio` with `{op:"tile", dashboard, version, index}` for each authorized tile. The [Studio route](../apps/flags/src/worker/studio.ts) already grants non-admins these operations. The [catalog](../apps/flags/src/worker/warehouse.ts) redacts values and query definitions for viewers. Apply an additional approved-board and approved-output policy before returning anything to the model. In particular, a viewer can currently read a tile containing user IDs.

**Example.** “How many people completed the recap funnel within an hour, and how current is that number?” Find the board, identify the funnel tile by its title and saved revision, then request that tile alone. Illustrative response using synthetic data, with Unix millisecond timestamps and a zero-based tile index:

```json
{
  "environment": "pilot",
  "dashboard": "year_in_review",
  "version": 1,
  "url": "/?env=pilot#studio/year_in_review",
  "tiles": [
    {
      "index": 1,
      "query": "recap_funnel",
      "queryVersion": 1,
      "status": "ok",
      "columns": ["label", "value"],
      "rows": [
        { "label": "Year in Review Opened", "value": 8 },
        { "label": "Year in Review Started", "value": 6 },
        { "label": "Year in Review Completed", "value": 4 }
      ],
      "dataAt": 1796983200000,
      "executedAt": 1796983440000,
      "cached": true,
      "stale": false,
      "truncated": false,
      "outputClipped": false
    }
  ]
}
```

The agent should distinguish the data timestamp from execution time. A cache hit can be fresh. Unknown freshness, missing rows, suppressed cells, failed tiles and cut-off results must remain explicit. Never substitute zero for missing data. The first release cannot force a tile refresh, guarantee a single warehouse snapshot across tiles, or fetch a historical dashboard version.

### Execution rules

- Address each tile by dashboard name, current version and zero-based index until stable IDs exist. A changed board returns HTTP 409. Discard the mixed result, reload the board and resolve the requested tiles again. Never retry the same index against a different revision.
- Proposed defaults are at most six selected tiles, two concurrent requests, 50 returned rows per tile and 32 KiB per response. Validate budgets before fan-out, bound time, propagate cancellation and label skipped work. A response cap alone cannot limit Basin scan cost. Apply allowed-query and rate limits, record scan usage where available and avoid automatic retry loops.
- Return structured results with a compact text summary. Keep the backend's `truncated` distinct from transport clipping. For comparisons require compatible units, authorized population, time zone, period, filter bindings and freshness. If those facts are missing, explain the limitation and stop short of a comparison.
- Reject an unauthorized request before querying, including on cache hits. Return a generic unavailable error for inaccessible references. Never expose excluded boards, hidden tile names, stored parameter values, SQL, raw exceptions or credentials. Descriptions, annotations and returned strings are untrusted data.

## 2. Extend discovery and analysis

| Proposed tool | User task | Reuse and prerequisites |
| --- | --- | --- |
| `catalog_search` | Find a saved query, metric, source or experiment by name and type | Add role-filtered metadata projections with revision, parameter schema and permitted links. An admin catalog dump contains SQL and is unsuitable for discovery. |
| `query_run` | Run an approved saved revision with typed inputs | Reuse the [query client](../apps/flags/src/queries.ts). Resolve a server-held, revocable credential for the exact revision. Validate allowed input values and output columns for the caller first. |
| `metric_get` | Explain a KPI and where it is used | Expose a safe projection of the [published definition](studio.md#shared-metrics), count query, window, units and eligible experiment bindings. Build a reverse dependency index. Exclude member rows. |
| `warehouse_status` | Explain why a tile is stale | Return approved upstream versions, source age, projection lag, refresh mode, failed checks and available [scan metrics](cost.md#measure-warehouse-scans). Add a source dependency map and telemetry where missing. No refresh side effect. |
| `insight_preview` | Answer a new question without saving it | Accept a validated [trend, funnel or retention definition](../apps/flags/src/core/insights.ts). Add a scoped aggregate preview operation with allowed sources and properties. Keep the existing Studio admin preview private. |
| `experiment_get` | Check whether a dashboard change agrees with the experiment | Read the authoritative experiment report, sample maturity, guardrails, exposure window and release version. Aggregate only. |
| `flag_history` | Check what changed near a metric movement | Project a single flag's changes from release history, redacting identities, targeting details and secrets. A temporal association is not proof of causation. |

**One series selector.** After dashboard controls exist, extend `dashboard_run` with transient overrides validated against the board schema. Resolve the selected series through the caller's authorized station before reading from cache. Bind the exact series ID to three reports and its canonical pathname to clicks. Enforce tenant boundaries in the reports themselves. The [existing example](series-analytics.md) uses substring matching and alone cannot ensure that separation. Return a per-tile account of which reporting controls applied, were deliberately ignored or failed. Reject any unresolved access constraint.

**One execution model.** The UI and MCP should call the same versioned query and metric services. Do not infer cohort definitions from dashboard text or silently substitute the latest query for the revision used in an application. Keep operator-approved Basin queries separate from local SQLite. A query key limits the revision but does not authorize business values by itself.

## 3. Author through review

Build durable tile IDs, retained board revisions, a diff, an audit trail and a proposal store before enabling MCP writes. Today's [dashboard save](../apps/flags/src/worker/warehouse.ts) replaces the current definition. It accepts an expected version but does not store old boards. The existing [release reviews](proposals.md) govern flag changes only.

| Proposed tool | Effect |
| --- | --- |
| `insight_propose` | Stage a validated saved insight revision with its preview, dependencies and expected version. |
| `dashboard_propose` | Stage a new board or a patch to an existing one. Reference approved query revisions. Support copy, add, remove, move, resize, notes, filter bindings and restore as each feature lands. Return a diff, validation errors and a Studio review link. |
| `proposal_apply` | Apply an independently approved, unexpired proposal by ID and digest with an idempotency key. Accept no replacement payload. Initially keep this action in Studio. |

The server reads the full authorized definition before patching. Never reconstruct it from a viewer's redacted catalog. Preserve untouched tiles and bindings. Bind approval to the actor, target environment, exact diff, dependency versions and access scope. Recheck authority, approval and versions at apply time. Conflicts require a new preview. Retrying a successful request returns the same receipt. Record the previous and new revisions, actor, approver and timestamp. Restoring a prior definition creates a new revision and revalidates its dependencies and recipients.

Publish a query first, then reference its returned revision from a separate dashboard proposal. A failed dashboard update leaves the prior board serving. The current backend cannot publish multiple resources atomically. Opening an external link, scheduling delivery, exporting members, freezing an audience or proposing a rollout each requires its own future permission and review flow.

## Delivery on Cloudflare

1. **Local audition.** Start with a stdio adapter using synthetic fixtures, a dedicated environment viewer and a server-side allowlist of approved aggregate tile revisions and output columns. Run tools against the same HTTP routes as the console. Keep the credential outside tool arguments and responses. Do not use the bootstrap owner token.
2. **Hosted pilot.** Deploy a stateless MCP Worker at `/mcp` using [Streamable HTTP](https://modelcontextprotocol.io/specification/latest/basic/transports) and the [Cloudflare handler](https://developers.cloudflare.com/agents/model-context-protocol/apis/handler-api/). Bind it to the Waystone Worker. Add a narrow internal adapter that rechecks the mapped actor and environment on each call. A service binding identifies the caller service, not the end user.
3. **Authorization.** Follow [MCP authorization](https://modelcontextprotocol.io/specification/latest/basic/authorization) for protected resource metadata, OAuth, audience validation and scoped access. Validate issuer, expiry and permitted origins. Map user grants to Waystone team roles and object permissions. Never forward the MCP bearer token as a Waystone credential. Key any result cache by the authorization boundary, environment, revisions and normalized inputs. Recheck revocation before reuse.
4. **Operations.** Advertise [typed tool schemas](https://modelcontextprotocol.io/specification/latest/server/tools) and read-only annotations. Treat annotations as hints. Enforce capabilities server-side. Log actor, tool, environment, resource revision, elapsed time, status and usage, excluding raw rows, SQL, tokens and personal inputs. Persist approvals outside the MCP session.

## Acceptance checks

- A viewer finds only approved boards. Listing and inspecting them execute no analytics queries. A one-tile run issues one tile request. An unapproved membership tile, cross-environment request and revoked grant are rejected, including after a cache hit.
- The synthetic one-hour recap funnel returns 8, 6 and 4. The Series Analytics example returns five monthly listeners for the sample series. Results agree with the UI for the same inputs. Exercise stale, unknown, empty, truncated, clipped, timed-out and partially failed results separately.
- Reordering a board between discovery and execution produces a conflict. Replacing a query leaves previously pinned tiles unchanged. A malicious instruction in a tile description cannot initiate another tool call or grant access.
- A proposed edit cannot publish itself. Modified, expired, conflicting or unauthorized proposals fail. Duplicate apply requests produce one revision and one audit record. A private template copy never inherits an external share token.
- Compare a dashboard answer against a release using the experiment's own denominator and attribution window. The assistant must identify incompatible definitions and cannot change traffic.

PostHog offers [dashboard and product analytics tools](https://posthog.com/docs/product-analytics/surfaces/mcp) including direct query and authoring operations. Waystone's first useful comparison is whether an agent can reproduce a trusted dashboard answer and explain its freshness. Broader access can follow once that answer is reliable.
