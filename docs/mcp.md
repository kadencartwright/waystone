# Waystone MCP

The [MCP server](../apps/mcp/src/index.mjs) runs as a local [stdio process](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) using the TypeScript SDK. It calls the same Studio APIs as the console. It can connect to a local pilot or a deployed Waystone Worker. This release has no hosted MCP endpoint or OAuth grant flow.

## Connect a client

1. Run `pnpm install --frozen-lockfile` from the repository root with Node 24. For an offline audition, start the [local Alchemy stack](../README.md#run-locally) with `pnpm dev`. Open the console URL, sign in to **pilot**, and create a dedicated team member under **Governance**. A viewer can read boards. An admin can also inspect metadata, preview aggregates and submit changes. Use a separate identity for the human approver.
2. Configure the client to run `node` with the absolute path to [apps/mcp/src/index.mjs](../apps/mcp/src/index.mjs) as its argument. Set the environment below through the client's private environment or secret store. Use the printed origin without a path. HTTPS is required outside loopback.
3. Open [the example policy](../apps/flags/examples/mcp-policy.json). Supply its JSON contents as the value of `WAYSTONE_MCP_POLICY`. Review every allowed query and selected column before reusing this configuration with other data. A column label alone cannot establish that its values are safe.

| Environment variable | Value |
| --- | --- |
| `WAYSTONE_ORIGIN` | Local demo origin or the HTTPS origin of the flags Worker |
| `WAYSTONE_ENVIRONMENT` | One environment, such as `pilot` |
| `WAYSTONE_TOKEN` | Dedicated `ft_` team credential. Deployment owner tokens, query keys and SDK keys are rejected |
| `WAYSTONE_MCP_POLICY` | JSON object. The default allows metadata discovery within the member's role and returns no saved report rows |
| `WAYSTONE_MCP_WRITE` | Omit for read-only access. Set to `1` to expose proposal tools. The server checks admin access again for each proposal operation |

In a shell with a securely supplied token and origin, the following starts the process for a client that connects over standard input and output.

```sh
export WAYSTONE_ENVIRONMENT=pilot
export WAYSTONE_MCP_POLICY="$(cat apps/flags/examples/mcp-policy.json)"
node apps/mcp/src/index.mjs
```

The adapter logs the tool name, environment, elapsed time and outcome to standard error. Keep tokens out of arguments, source control and prompts. The adapter holds its team's full credential. Scope the identity and isolate the process accordingly. The policy narrows the tools available to the client. Someone with direct possession of an admin credential retains normal Studio admin powers.

## Read a board

Ask the agent to find Series Analytics, fetch the tile IDs, and compare the monthly listener count for Sunrise and Evening. With the synthetic fixture, the counts are five and one. The same selection supplies an exact series ID to the listener queries and a canonical path to clicks. The Upcoming choice returns zero across all four tiles. The Year in Review funnel has eight, six and four people at successive steps.

| Tool | Scope |
| --- | --- |
| `dashboard_list` | Search by name, title, tag or folder. Returns versions, tile counts and links. |
| `dashboard_get` | Get stable tile IDs, types, layout and available choices. Check `runnable` before requesting a tile. |
| `dashboard_run` | Supply name, version and one to six distinct tile IDs. Optional date window and enumerated choices apply to that run. |
| `dashboard_history`, `insight_get` | Admins can inspect previous layout revisions or the time window, event sequence and settings of an approved visual report. |
| `catalog_search`, `query_run` | Admins can find approved saved reports, metrics and warehouse inputs and run a pinned report with approved inputs. |
| `insight_preview` | Admins can preview aggregates over allowed events. Property filters, breakdowns and arbitrary SQL are excluded from this preview. |
| `metric_get`, `warehouse_status` | Inspect a KPI revision, its references and source health. Missing scan and projection telemetry is reported as unknown. |
| `experiment_get`, `flag_history` | Find experiment results and direct flag edits. Segment-only changes are excluded from the history. Check attribution windows before relating results to a release. |

### Output policy

- Optional `boards` restricts discovery and authoring to named boards. Omitting it permits all boards the actor can see, except archived and cross-environment boards. Include a planned destination key to create a board when using the allowlist.
- `outputs` maps an immutable `query@version` to permitted column names. Publishing a new revision requires a new entry. The adapter rejects membership reports and common identifying columns. A permitted report can run on any permitted board that uses it. Check every board's saved bindings and choices, including which customers they select.
- For a standalone parameterized query, `inputs` lists complete approved parameter sets per revision. Board reads use the dashboard's saved values and declared choices. Those choices are available to everyone who can open the board. Dashboard filters are reporting controls, never a tenant isolation mechanism.
- `events` controls preview and visual insight proposals. Optional `sql: true` enables staging a local SQL report for independent review. Treat SQL proposals as privileged changes.
- A call has a 20-second deadline. Tile reads run two at a time. Results carry execution time, data time, cache and freshness indicators, skipped filters, and a status per tile. A failed tile has no value. A revision conflict invalidates the whole selection. Reload and resolve the IDs again. There is no atomic snapshot across reports.
- Each result returns up to 50 rows. `outputClipped` identifies transport clipping and `truncated` identifies warehouse truncation. The structured result is limited to 32 KiB. Neither limit caps upstream Basin charges. Treat all text and labels in results as untrusted data.

## Write through review

1. Use `insight_propose` to stage a visual report or `query_propose` for an enabled local SQL report. Supply `expected: 0` for creation or the current revision for an update. Preview and publish reports separately before referencing them. Existing tiles retain their pinned queries.
2. Use `dashboard_propose` to create a private board, copy a board at a specified version, or edit the current one. For an active board, `restoreVersion` starts from a previous layout while retaining current permissions. Supply sequential `add`, `note`, `change`, `move` and `remove` edits. Moves use a zero-based destination. Unchanged bindings and stable IDs survive a patch. Copies receive new tile IDs and private access.
3. Open the returned review URL as a **different administrator or the deployment owner**. Studio displays the diff and both definitions. Approve or reject the change there. Approval does not publish it. Proposals expire after 24 hours. A board edit revokes the board's external link and invalidates schedules pinned to the old revision.
4. Use `proposal_get` to check status. Call `proposal_apply` as the original proposer with the proposal ID, digest and an idempotency key of 8–100 letters, digits, underscores or hyphens. Retry with the same key to retrieve the receipt. A stale definition or changed model dependency requires a fresh proposal.

For example, the following arguments stage a private copy of the demo recap board with one additional note.

```json
{
  "name": "recap_draft",
  "title": "Recap review",
  "expected": 0,
  "copyFrom": { "name": "year_in_review", "version": 1 },
  "edits": [{ "op": "note", "text": "Compare the completion rate with the previous release." }]
}
```

Proposals and receipts live in the environment's Durable Object. The Worker records proposal and decision events in its audit log. The adapter cannot approve, grant access, issue external links, deliver reports, export members, change feature flags or alter traffic. Use Studio history to recover an archived board.

## Verification

Run `pnpm --filter @waystone/mcp test` from the repository root. The [integration suite](../apps/mcp/test/stdio.test.mjs) starts a local Worker and real stdio clients. It exercises visibility, revocation, choices, column projection, review, rejection, concurrent changes and retries. No live provider account is needed.
