# Warehouse row counters

The Studio catalog shows the size of the local events and experiment facts tables. [Warehouse](../apps/flags/src/worker/warehouse.ts) updates those totals in the same Durable Object transaction as the data and the projection checkpoint. An interrupted batch rolls back all three. The counters do not change analytics queries, model outputs or the contents of Iceberg.

## Counting rules

- SQLite `changes()` returns the rows changed by the preceding statement on the target table. It excludes index writes and rows removed by cascading deletes. Waystone adds successful inserts and subtracts expired rows once per affected table and batch.
- Event keys include the source and UUID. Experiment facts use the fact ID. A retry of an existing key contributes zero. A lake refresh can update an existing event without growing the table. Identity links and replacements still invalidate dependent query caches.
- [Operational erasure](../apps/flags/src/worker/warehousePrivacy.ts) subtracts rows actually removed, including rows in local lake source snapshots. Overlapping subject and unit matches count once. A source snapshot replacement sets its own total from the filtered snapshot length.
- A missing catalog entry triggers an initial count. A negative total triggers a recount of that table. The first scheduled warehouse tick and then the first tick at least seven days after each audit verify both base counts and repair drift. The audit timestamp survives restarts. Each audit reads the retained base rows once.

## Reproduce the local measurement

From the repository root with dependencies installed and Node.js 24.10 or newer, run

```sh
node apps/flags/scripts/benchmark-counters.ts
```

The [benchmark](../apps/flags/scripts/benchmark-counters.ts) runs the warehouse in a fresh SQLite Durable Object under Miniflare. It adds up `rowsRead` and `rowsWritten` across SQL cursors during each operation. Each batch has 100 new events and 40 new experiment facts with owners. The loaded sample starts after 20 batches. Cleanup adds one matching event and two facts, then erases those three rows with 2,940 unrelated rows retained. The audit deliberately corrupts the catalog count before a tick, verifies the repair, and reconstructs the warehouse before the next tick.

| Operation                                 | Previous SQL reads | Current SQL reads | Previous SQL writes | Current SQL writes |
| ----------------------------------------- | -----------------: | ----------------: | ------------------: | -----------------: |
| First batch                               |                142 |                 2 |                 640 |                780 |
| Same batch size after 2,800 retained rows |              2,942 |                 2 |                 640 |                780 |
| Operational cleanup                       |              5,898 |                26 |                   5 |                  5 |
| Audit of 2,940 rows                       |                  — |             2,940 |                   — |                  0 |
| Next tick after restart                   |                  — |                 0 |                   — |                  0 |

The previous columns use the same harness with the warehouse and privacy modules from `82390a4`. The script checks the current implementation and fails if projection or cleanup reads grow beyond the fixture's bounds, the counts drift, or the audit repeats after restart. The [regression tests](../apps/flags/test/warehouse-counters.test.ts) also cover duplicates, expiration, rollback, lake replacements, aliases and cache invalidation.

The two reads in each projection come from checking the retention cutoffs. The previous implementation also recounted every retained event and fact after each mixed batch. Expiring a large set of rows still requires work proportional to the data removed. Cleanup costs also depend on matching rows, any local source snapshots and downstream models that need refreshing.

## Index and measurement costs

Lookup indexes on event user IDs and fact units add one SQL index write per new event and fact, or 140 additional writes per measured batch. The identity map also indexes user IDs. A partial index covers older or imported identity events with alias properties. Ordinary projected events have those properties removed, so they contribute no alias index entries. Existing installations pay a one-time index build cost and all installations use additional storage.

These are synthetic local cursor totals. They exclude initial schema setup, Durable Object KV access, payload size, CPU time, network traffic, production storage and other services. A zero in the audit write column still involves KV writes. Use production metering to estimate the billing impact.
