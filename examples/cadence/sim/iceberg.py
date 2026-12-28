# /// script
# requires-python = "==3.12.*"
# dependencies = [
#   "pyiceberg[pyarrow,sql-sqlite]==0.12.0",
#   "pyarrow==26.0.1",
#   "datafusion==55.0.0",
# ]
# ///
"""Verify the captured streams and the actual generated SQL on local Iceberg snapshots."""

from datetime import datetime, timezone
from importlib.util import module_from_spec, spec_from_file_location
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from time import perf_counter
from urllib.parse import unquote, urlparse

from datafusion import RuntimeEnvBuilder, SessionConfig, SessionContext
import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.dataset as ds
import pyarrow.json as arrow_json


def context(path):
    runtime = RuntimeEnvBuilder().with_temp_file_path(str(path)).with_fair_spill_pool(3 * 1024**3)
    return SessionContext(SessionConfig().with_target_partitions(4), runtime)


def append(lake, name, data):
    schema = lake.schemas[name]
    arrival = pa.scalar(datetime.now(timezone.utc), type=schema.field("__ingest_ts").type)
    fields = [pa.repeat(arrival, len(data)) if f.name == "__ingest_ts"
              else pc.cast(data[f.name], f.type) for f in schema]
    table = pa.Table.from_arrays(fields, schema=schema)
    lake.catalog.load_table(("product", name)).append(table)


def ingest(lake, path, name, expected):
    # Use bulk local writes to keep the large simulation independent of HTTP limits.
    schema = pa.schema(list(lake.schemas[name])[:-1])
    reader = arrow_json.open_json(
        path / (name + ".ndjson"),
        read_options=arrow_json.ReadOptions(block_size=4 * 1024**2),
        parse_options=arrow_json.ParseOptions(explicit_schema=schema, unexpected_field_behavior="error"),
    )
    batches, total = [], 0
    for batch in reader:
        batches.append(batch)
        total += len(batch)
        if len(batches) == 12:
            append(lake, name, pa.Table.from_batches(batches))
            batches = []
    if batches:
        append(lake, name, pa.Table.from_batches(batches))
    assert total == expected, (name, total, expected)


def history(ctx, lake, start, end, as_of):
    # Each 20-row group has ten listeners, four locked clicks, three opens,
    # two offer interactions and one activation. After 2M people, add heartbeats.
    for lo in range(start, end, 250_000):
        hi = min(lo + 250_000, end)
        table = ctx.sql(f"""
            WITH numbered AS (
                SELECT i, i % 20 AS p, CAST(floor(i / 20) AS BIGINT) * 10 AS g
                FROM range({lo},{hi}) AS sequence(i)
            ), mapped AS (
                SELECT i,
                  CASE WHEN i>=4000000 THEN i%2000000
                    ELSE g + CASE WHEN p<4 THEN 0 WHEN p<7 THEN 1 WHEN p<9 THEN 2
                      WHEN p=9 THEN 3 WHEN p<12 THEN 4 WHEN p<14 THEN 5
                      WHEN p<16 THEN 6 WHEN p<18 THEN 7 WHEN p=18 THEN 8 ELSE 9 END
                  END AS u,
                  CASE WHEN i>=4000000 THEN 'PlaybackHeartbeat'
                    WHEN p IN (0,4,7,9) THEN 'LockedEpisodeClicked'
                    WHEN p IN (1,5,8) THEN 'UpgradeModalOpened'
                    WHEN p IN (2,6) THEN 'UpgradeModalInteracted'
                    WHEN p=3 THEN 'SubscriptionActivated'
                    ELSE 'PageViewed' END AS label, p
                FROM numbered
            ), timed AS (
                SELECT i,label,'h'||CAST(u AS VARCHAR) AS uid,
                    {as_of} - 1036800000 + (u%25000)*30000 + p*1000 AS t
                FROM mapped
            )
            SELECT 'cadence' AS project_id,'cadence' AS tenant_id,
                CASE WHEN label='SubscriptionActivated' THEN 'domain' ELSE 'browser' END AS source,
                uid AS subject, 'history-'||CAST(i AS VARCHAR) AS uuid, label AS event,
                uid AS distinct_id,label='SubscriptionActivated' AS is_identified,
                CAST(NULL AS VARCHAR) AS session_id, uid AS device_id,
                t AS occurred_at_ms, t+5 AS received_at_ms, 1 AS wire_rev,
                'payload-'||CAST(i AS VARCHAR) AS payload_digest,
                '{{"episode":"ep-2"}}' AS properties_json FROM timed
        """).to_arrow_table()
        append(lake, "events_v1", table)


def add_controls(lake, directory):
    # Ten denied groups, one device linked to a denied owner and another
    # linked to a permitted owner. A second tenant must not affect the counts.
    prototype = json.loads(next((directory / "changes_v1.ndjson").open()))
    controls = []
    for subject in [f"h{i}" for i in range(100)] + ["blocked"]:
        controls.append(dict(prototype, distinct_id=subject, denied=True, denial_reason="withdraw"))
    for device, owner in [("h100", "blocked"), ("h101", "verified")]:
        controls.append(dict(prototype, distinct_id=device, person_id=owner, kind="link", denied=None))
    for pos, change in enumerate(controls):
        change.update(seq=10_000_000 + pos, logical_id=f"history-{pos}")
    schema = pa.schema(list(lake.schemas["changes_v1"])[:-1])
    append(lake, "changes_v1", pa.Table.from_pylist(controls, schema=schema))
    foreign = json.loads(next((directory / "events_v1.ndjson").open()))
    foreign.update(tenant_id="other", uuid="foreign", subject="other", distinct_id="other")
    schema = pa.schema(list(lake.schemas["events_v1"])[:-1])
    append(lake, "events_v1", pa.Table.from_pylist([foreign], schema=schema))


def register_snapshots(lake, ctx):
    ctx.sql("CREATE SCHEMA product").collect()
    size = 0
    for name in lake.schemas:
        table = lake.catalog.load_table(("product", name))
        paths = []
        for task in table.scan().plan_files():
            # Append-only, unpartitioned test tables. Fail closed on unsupported metadata.
            assert not task.delete_files
            url = urlparse(task.file.file_path)
            assert url.scheme == "file" and not url.netloc
            paths.append(unquote(url.path))
            size += task.file.file_size_in_bytes
        ctx.register_dataset("product." + name, ds.dataset(paths, format="parquet"))
    return size


def expected(load, n):
    groups = min(n, 4_000_000) // 20
    denied_groups = 10 if n else 0
    linked = 1 if n else 0
    allowed = groups - denied_groups
    # One linked person had four events before the later heartbeat-only rounds.
    heartbeat_copies = max(0, n - 4_000_000) // 2_000_000
    removed = denied_groups * 20 + linked * 4 + (denied_groups * 10 + linked) * heartbeat_copies
    clicks = min(load["listeners"], load["logical"] // 100)
    return {
        "rows_total": n + load["distinctIds"] - removed,
        "people": load["listeners"] + allowed * 10 - linked,
        "interactions": load["logical"] // 100 + allowed * 2 - linked,
        "activations": load["activations"] + allowed - linked,
    }, {
        "LockedEpisodeClicked": clicks + allowed * 4 - linked,
        "UpgradeModalOpened": clicks + allowed * 3 - linked,
        "SubscriptionActivated": load["activations"] + allowed - linked,
    }


def verify(directory, root, config):
    # Instantiate the local Alchemy provider's warehouse. No sockets or cloud catalog.
    spec = spec_from_file_location("local_basin", config["script"])
    basin = module_from_spec(spec)
    spec.loader.exec_module(basin)
    lake = basin.Warehouse(root, config["schemas"], 0)
    load = config["input"]
    ingest(lake, directory, "events_v1", load["eventRows"]["rows"])
    ingest(lake, directory, "changes_v1", load["changeRows"]["rows"])
    results = []
    previous = 0
    for n in config["history"]:
        if n and not previous:
            add_controls(lake, directory)
        history(context(root), lake, previous, n, load["asOf"])
        previous = n
        ctx = context(root)
        size = register_snapshots(lake, ctx)
        totals, funnel = expected(load, n)
        t0 = perf_counter()
        rows = ctx.sql(config["audit"]).to_arrow_table().to_pylist()
        t1 = perf_counter()
        assert rows == [totals], (n, rows, totals)
        def check(points):
            assert len(points) == 3 and {p["label"]: p["value"] for p in points} == funnel, (n, points, funnel)

        outcome = dict(history=n, parquetBytes=size, auditSeconds=round(t1-t0, 3),
                       counts=totals, funnel=funnel)
        try:
            check(ctx.sql(config["funnel"]).to_arrow_table().to_pylist())
            outcome["funnelSeconds"] = round(perf_counter()-t1, 3)
        except Exception as error:
            if "Resources exhausted" not in str(error):
                raise
            outcome["funnelError"] = "DataFusion memory limit"
            outcome["failedAfterSeconds"] = round(perf_counter()-t1, 3)

        # Test the Cadence-specific single-reference plan in a new query
        # context with the same input files and pool. This writes no projection.
        del ctx
        ctx = context(root)
        register_snapshots(lake, ctx)
        start = perf_counter()
        check(ctx.sql(config["alternative"]).to_arrow_table().to_pylist())
        outcome["alternativeSeconds"] = round(perf_counter() - start, 3)

        # One private, short-lived projection per immutable snapshot, measured
        # separately. No bypass of the ranked view, tenant or denial predicates.
        if n == config["history"][-1] or "funnelError" in outcome:
            del ctx
            ctx = context(root)
            register_snapshots(lake, ctx)
            target = root / f"scoped-{n}.parquet"
            start = perf_counter()
            ctx.sql(config["projection"]).write_parquet(str(target))
            ctx.register_parquet("events", str(target))
            ready = perf_counter()
            check(ctx.sql(config["report"]).to_arrow_table().to_pylist())
            outcome["projectionSeconds"] = round(ready-start, 3)
            outcome["projectedFunnelSeconds"] = round(perf_counter()-ready, 3)
        results.append(outcome)
        print(json.dumps(results[-1]), flush=True)
        (directory / "iceberg.json").write_text(json.dumps(results, indent=2) + "\n")


if __name__ == "__main__":
    directory = Path(sys.argv[1]).resolve()
    with TemporaryDirectory(prefix="cadence-iceberg-", dir=directory) as temp:
        verify(directory, Path(temp), json.loads((directory / "queries.json").read_text()))
