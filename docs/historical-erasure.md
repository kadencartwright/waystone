# Deleting a person's event history

**Deferred beyond the MVP.** An administrator should be able to delete a verified person's Waystone-managed history, including pre-login activity linked to the account. This covers the event deletion use case in [PostHog's person API](https://posthog.com/docs/data/persons#deleting-person-data). A consent withdrawal alone leaves existing history intact.

The [MVP procedure](privacy.md) suppresses collection and clears operational records. Waystone's readers hide the person's rows, which remain in the tables. The prototype below runs locally on synthetic data. It is separate from the deployed Workers and the MVP rollout checks.

## Proposed implementation

1. **Preserve the evidence needed to find the rows.** After the [project's control object](../apps/flags/src/worker/product.ts) verifies the canonical ID, save the project, the aliases it recorded, subject digests and person-level experiment unit hashes. Keep the identifiers encrypted, restrict them to the deletion job and discard them after verification. Keep permanent suppression digests and an audit record without raw IDs. Reuse the same job on retry. A rejected alias must never authorize deletion of its owner.
2. **Stop new exposure.** Continue suppressing measurement and remove matching rows from Studio, caches and targeting. Apply the same protection to generic imports of managed tables. Invalidate dependent reports and models and block reads of affected inputs until safe. Keep independent reports and flag evaluation available. Persist suppression across backfills and restores.
3. **Rewrite the affected Iceberg files.** Keep the Effect Worker and D1 responsible for authorization, job state and retries. Run a private [Cloudflare Container](https://developers.cloudflare.com/containers/) with [PyIceberg and the Basin REST catalog](https://developers.cloudflare.com/basin-catalog/config-examples/pyiceberg/), provisioned through Alchemy. Give only the maintenance process the dedicated catalog and R2 write credential. [Basin SQL](https://developers.cloudflare.com/basin-sql/reference/limitations-best-practices/) can verify results. Its read-only endpoint cannot execute deletes. Batch requests by project to reduce file rewrites, checkpoint each table separately and retry conflicting commits against a fresh snapshot.
4. **Prove the rows stay gone.** Check every table after in-flight writes settle, including [direct fact deliveries](../apps/flags/src/worker/product.ts) and rows already handed to a stream. Recheck new commits for delayed rows. A successful send or one empty scan cannot prove delivery is finished. Rebuild affected models from clean inputs before serving cached results again.
5. **Verify storage cleanup separately.** Use [catalog-managed snapshot expiration and file cleanup](https://developers.cloudflare.com/basin-catalog/deleting-data/). Track snapshots and files that still contain the records, including any protected by branches or tags. [Cloudflare's default policy](https://developers.cloudflare.com/basin-catalog/table-maintenance/) keeps at least five snapshots and expires only snapshots older than 30 days. A quiet table may retain a pre-deletion snapshot indefinitely. Choose an explicit maintenance policy and verify cleanup on quiet tables before promising a deadline. Never remove Iceberg objects directly from R2.

Report operational cleanup, removal from current tables and verified storage cleanup separately. Return a pending status when any requested stage is incomplete. Record snapshot IDs, counts, retry state and timestamps. Keep manual confirmation for independently managed copies separate from evidence collected by the job.

## Matching rules

Every predicate must first restrict `project_id` to the authorized environment. Match all copies and revisions.

| Table | Scope |
| --- | --- |
| `waymark.events` | Match the canonical ID and verified aliases against `distinct_id`, plus matching nonempty subject digests. Public events can have an empty subject. |
| `waymark.identity_facts` | Match `distinct_id` and `source_id`. These rows hold trait values. |
| `waymark.denials` | Keep. The erasure row is what hides a late or restored copy. It holds the ID itself. |
| `waymark.repeats` | Keep. It holds only event UUIDs. Entries for removed events match nothing. |
| `waymark.identities` | Remove matching links, decisions and profile versions by either ID. Never infer a link from a disputed event or a free-form property. |
| `waymark.links` | Remove matching links by `distinct_id` or `person_id`. |
| `waymark.facts` | Match nonempty subject digests or person-level experiment units. Preserve release markers and independent group results. |
| `waymark.datasets` | Require an explicit identity mapping for personal imports. Check every generation and staged page, avoid exposing older rows when removing a newer value, filter subsequent imports and rebuild dependent models. The listener profiles already normalize `user_id`. |

The proposed automation covers Waystone's own tables and mapped copies. Track unmapped personal data as unresolved. Editing an upstream SQL Server database, a vendor account, independent exports or external backups requires a separate process.

## Evidence

Run `uv run --no-project scripts/test-iceberg-erasure.py` from the repository root. The [local test](../scripts/test-iceberg-erasure.py) uses temporary Parquet files, real Iceberg snapshots and a SQLite catalog. It tests the ownership columns of the events, identities and facts tables as they were before the `person_id` column left `events` and `identity_facts` was added, project isolation, pre-login events, duplicate rows, retries, a late append and time travel. In the local catalog, expiring the affected snapshots removed time-travel access but left the original Parquet files on disk until the temporary directory was removed. This does not measure Basin’s managed file cleanup. The test uses synthetic data only.

Before enabling this future feature, repeat against an isolated Basin catalog with the real sinks. Interrupt a multi-table job, race a stream write, retry, backfill a mapped source and confirm unaffected accounts and projects remain intact. Check current reports, audience membership, time travel and removal of obsolete files. Measure elapsed time, bytes scanned and rewritten, compute and retained storage for the [cost checks](cost.md).
