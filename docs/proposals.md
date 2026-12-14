# Rollout proposals from experiment results

Open **Experiments → View results → Rollout review**. The Worker computes the available choices from the published experiment and its current D1 report. An editor, admin or deployment owner can propose a qualifying variant. **A proposal creates a pending review. Live traffic changes only after another authorized person approves.**

## When a choice appears

- Every arm needs the predeclared minimum number of mature units. Maturity includes the attribution window and any configured late-event allowance. Pending units are visible and excluded from the statistics.
- A sample ratio mismatch blocks all choices. Check assignment and exposure logging before acting.
- A challenger must earn the [statistics engine's](../apps/flags/docs/statistics.md) `ship` decision. Its interval must clear the primary target and every configured harm limit. If several challengers qualify against control, choose one explicitly. Their comparisons against control do not establish which challenger is best.
- Control is offered only when **every** challenger is rejected. This is a rollback of the tested allocation, leaving unrelated release changes intact.
- The experiment must be running. A partial layer, percentage rollout between 0% and 100%, ramp or schedule requires a manual review. The rollout hash uses the experiment ID, so removing it could change who qualifies. A full layer and fixed 0% or 100% rules keep the same audience.

The proposed release starts from the live version. It removes the experiment from its flag and gives the selected variant all the weight. Rule conditions, fallback values, payloads, groups, segments, other flags and event rules stay in place. The usual design and audience checks still apply. Unpublished local edits are excluded.

## Review and audit

Open **Governance → Reviews**. Inspect the change and expand **Decision and intervals by variant** to see the saved report. A different reviewer, admin or owner can approve or reject. The author can withdraw. A revoked author's pending proposals are cancelled. Publishing a newer release supersedes older requests.

Approval re-runs the gates against the latest report. If the chosen variant no longer qualifies, the request stays pending. Reject or withdraw it, inspect the latest results and resubmit if appropriate. If another cohort matures between rechecking and committing the release, refresh and retry. The D1 transaction checks the mature denominator again. In a two-step experiment, only units whose activation, outcome window and delivery grace have completed count toward approval. Units that never activated stay outside that denominator. The review preserves the original evidence and a separate approval-time report. Both snapshots contain aggregate counts, intervals, decision reasons, the experiment definition, timestamp, flag, selected variant and base release version.

These gates apply to the experiment proposal flow. Existing permissions for ordinary drafts, independent review and direct publication still apply. Require approval in the environment policy to prevent direct publication.

## API

Use the same management credential as the console. All paths below follow `/v1/{environment}/`.

1. `GET recommend/{experimentId}` returns the experiment, report, pending count and `rollout` with its release version, eligible variants and a reason.
2. `POST recommend/{experimentId}` with `{"version":1,"variant":"compact"}` recomputes the report and queues the proposal. Supply the displayed version to detect intervening changes. You may omit the variant when there is exactly one choice. The server derives the release content and evidence. HTTP 201 includes the review ID, version, pending state, action and variant.
3. `GET reviews/{id}` includes `evidence` and, once approved, `approvalEvidence`. Use [the normal review API](../apps/flags/docs/governance.md) to decide the request.

Run `pnpm --filter @waystone/flags test test/proposals.test.ts` for the local Worker and D1 checks.
