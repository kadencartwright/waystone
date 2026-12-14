# /// script
# requires-python = "==3.12.*"
# dependencies = ["pyiceberg[pyarrow,sql-sqlite]==0.12.0", "pyarrow==26.0.1"]
# ///
"""Exercise account deletion with synthetic data and a disposable local Iceberg catalog."""

from pathlib import Path
from tempfile import TemporaryDirectory

import pyarrow as pa
from pyiceberg.catalog.sql import SqlCatalog
from pyiceberg.expressions import And, EqualTo, In, Or


def predicates(project, ids, subjects, person_units):
    # Never match the empty subject used for public events and release markers.
    if not project or not ids or not all(ids) or not all(subjects) or not all(person_units):
        raise ValueError("Expected a project and nonblank deletion keys")
    scoped = EqualTo("project_id", project)
    owner = Or(In("distinct_id", ids), In("person_id", ids))
    return {
        "events": And(scoped, Or(owner, In("subject", subjects))),
        "identities": And(scoped, owner),
        "facts": And(scoped, Or(In("subject", subjects), In("unit", person_units))),
    }


def exercise(root):
    catalog = SqlCatalog("local", uri="sqlite:///:memory:", warehouse=root.as_uri())
    catalog.create_namespace("waymark")
    filters = predicates("live", ["alice", "anon"], ["alice-hash"], ["person-unit"])
    # Use only the columns relevant to ownership. A mixed file forces a rewrite.
    fixtures = {
        "events": (
            ["project_id", "distinct_id", "person_id", "subject"],
            [
                ("live", "anon", "anon", ""),  # before login
                ("live", "alias", "alice", ""),  # resolved at ingestion
                ("live", "alice", "alice", "alice-hash"),
                ("live", "alice", "alice", "alice-hash"),  # redelivery
            ],
            [("live", "bob", "bob", ""), ("other", "alice", "alice", "alice-hash")],
        ),
        "identities": (
            ["project_id", "distinct_id", "person_id"],
            [("live", "anon", "alice"), ("live", "alice", "alice")],
            [("live", "bob", "bob"), ("other", "anon", "alice")],
        ),
        "facts": (
            ["project_id", "subject", "unit"],
            [("live", "alice-hash", "person-unit"), ("live", "", "person-unit")],
            [
                ("live", "", ""),  # release
                ("live", "", "group-unit"),
                ("other", "alice-hash", "person-unit"),
            ],
        ),
    }

    for name, (fields, remove, keep) in fixtures.items():
        rows = [dict(zip(fields, values, strict=True)) for values in remove + keep]
        data = pa.Table.from_pylist(rows)
        table = catalog.create_table(("waymark", name), schema=data.schema)
        table.append(data)
        original = table.current_snapshot().snapshot_id
        original_file = next(iter(table.scan().plan_files())).file.file_path
        predicate = filters[name]

        def verify():
            table.refresh()
            assert table.scan(row_filter=predicate).count() == 0
            remaining = table.scan().to_arrow().to_pylist()
            assert sorted(tuple(row[k] for k in fields) for row in remaining) == sorted(keep)

        table.delete(delete_filter=predicate)
        verify()
        # A retry must be safe, even after a lost acknowledgement.
        table.delete(delete_filter=predicate)
        verify()
        assert table.scan(snapshot_id=original, row_filter=predicate).count() == len(remove)

        # An already accepted stream batch can arrive after a successful delete.
        table.append(data.slice(0, 1))
        assert table.scan(row_filter=predicate).count() == 1
        table.delete(delete_filter=predicate)
        verify()
        # Test metadata expiration on this disposable catalog only. It does
        # not establish that an object store has removed the underlying file.
        contaminated = [
            snapshot.snapshot_id
            for snapshot in table.snapshots()
            if table.scan(snapshot_id=snapshot.snapshot_id, row_filter=predicate).count()
        ]
        assert original in contaminated
        table.maintenance.expire_snapshots().by_ids(contaminated).commit()
        verify()
        assert all(table.snapshot_by_id(sid) is None for sid in contaminated)
        assert table.io.new_input(original_file).exists()
        print(
            f"waymark.{name}: kept {len(keep)}, removed {len(remove)} + 1 late row, "
            f"expired {len(contaminated)} snapshots, original file still present"
        )


if __name__ == "__main__":
    with TemporaryDirectory() as folder:
        exercise(Path(folder))
