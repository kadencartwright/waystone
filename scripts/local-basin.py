# /// script
# requires-python = "==3.12.*"
# dependencies = [
#   "pyiceberg[pyarrow,sql-sqlite]==0.12.0",
#   "pyarrow==26.0.1",
#   "datafusion==55.0.0",
# ]
# ///
"""Local bindings for Basin streams and SQL. Started by the Alchemy dev stack."""

import hmac
import json
import math
import os
import re
from datetime import date
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import pyarrow as pa
from datafusion import SQLOptions, SessionConfig, SessionContext, udf
from pyiceberg.catalog.sql import SqlCatalog

TABLES = {"events", "identities", "facts", "datasets"}
TYPES = {
    "bool": pa.bool_(),
    "int64": pa.int64(),
    "float64": pa.float64(),
    "string": pa.large_string(),
}
READ_ONLY = SQLOptions().with_allow_ddl(False).with_allow_dml(False).with_allow_statements(False)


def unique_object(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError("Duplicate JSON key")
    return obj


def valid(kind, value):
    if kind == "int64":
        return type(value) is int and abs(value) < 2**53
    if kind == "float64":
        return type(value) in (int, float) and math.isfinite(value)
    if kind == "bool":
        return type(value) is bool
    return type(value) is str


def json_getter(name, kind):
    """Basin's typed JSON accessors return SQL NULL for missing or mismatched values."""

    def extract(payload, key):
        if payload is None or key is None:
            return None
        try:
            obj = json.loads(payload)
        except (ValueError, RecursionError):
            return None
        value = obj.get(key) if isinstance(obj, dict) else None
        return value if valid(kind, value) else None

    def evaluate(payloads, keys):
        pairs = zip(payloads.to_pylist(), keys.to_pylist(), strict=True)
        return pa.array([extract(payload, key) for payload, key in pairs], type=TYPES[kind])

    return udf(evaluate, [pa.string(), pa.string()], TYPES[kind], "immutable", name)


class Warehouse:
    def __init__(self, root, schemas):
        if not isinstance(schemas, dict) or schemas.keys() != TABLES:
            raise ValueError("Invalid local stream list")
        self.schemas = {}
        for table, fields in schemas.items():
            if not isinstance(fields, dict) or fields.get("project_id") != "string":
                raise ValueError("Missing project scope")
            if any(
                not re.fullmatch("[a-z][a-z0-9_]*", name) or kind not in TYPES
                for name, kind in fields.items()
            ):
                raise ValueError("Invalid stream field")
            self.schemas[table] = pa.schema(
                [pa.field(name, TYPES[kind], nullable=False) for name, kind in fields.items()]
            )
        self.fields = schemas
        root.mkdir(mode=0o700, parents=True, exist_ok=True)
        # SQLite tracks Iceberg metadata pointers. Iceberg commits the actual rows to Parquet.
        self.catalog = SqlCatalog(
            "waystone", uri=f"sqlite:///{root}/catalog.db", warehouse=root.as_uri()
        )
        self.catalog.create_namespace_if_not_exists("waymark")
        for table, schema in self.schemas.items():
            current = self.catalog.create_table_if_not_exists(("waymark", table), schema=schema)
            if not schema.equals(current.schema().as_arrow()):
                raise ValueError(f"Existing local Iceberg schema differs for {table}")

    def append(self, table, rows):
        fields = self.fields[table]
        if not isinstance(rows, list) or not rows:
            raise ValueError("Expected a nonempty stream batch")
        for row in rows:
            if (
                not isinstance(row, dict)
                or row.keys() != fields.keys()
                or any(not valid(kind, row[name]) for name, kind in fields.items())
            ):
                raise ValueError("Invalid stream row")
        batch = pa.Table.from_pylist(rows, schema=self.schemas[table])
        self.catalog.load_table(("waymark", table)).append(batch)

    def query(self, sql):
        if not isinstance(sql, str) or not re.match(r"\s*(SELECT|WITH)\b", sql, re.I):
            raise ValueError("Expected a read query")
        context = SessionContext(SessionConfig().with_information_schema(False))
        context.sql("CREATE SCHEMA waymark").collect()
        for suffix, kind in (("str", "string"), ("int", "int64"), ("float", "float64"), ("bool", "bool")):
            context.register_udf(json_getter("json_get_" + suffix, kind))
        # Bind the latest committed snapshots for each query, including schema-only tables.
        for name in self.schemas:
            table = self.catalog.load_table(("waymark", name))
            data = table.scan().to_arrow()
            batches = data.to_batches() or [pa.RecordBatch.from_pylist([], schema=data.schema)]
            context.register_record_batches("waymark." + name, [batches])
        return context.sql(sql, options=READ_ONLY).to_arrow_table().to_pylist()


def encode_scalar(value):
    if isinstance(value, date):
        return value.isoformat()
    raise ValueError("Unsupported SQL result")


class Handler(BaseHTTPRequestHandler):
    timeout = 30

    def log_message(self, *_):
        # Request URLs, headers and bodies may contain local credentials or user data.
        pass

    def respond(self, status, body=b""):
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        authorization = self.headers.get_all("Authorization", [])
        if len(authorization) != 1 or not hmac.compare_digest(
            authorization[0].encode(), self.server.bearer
        ):
            return self.respond(403)
        # Compare the original request target, before http.server normalizes leading slashes.
        target = self.requestline.split()[1]
        if target != "/query" and target not in self.server.streams:
            return self.respond(404)
        lengths = self.headers.get_all("Content-Length", [])
        if (
            self.headers.get_content_type() != "application/json"
            or "Transfer-Encoding" in self.headers
            or len(lengths) != 1
            or not re.fullmatch(r"[0-9]{1,8}", lengths[0])
            or not 0 < int(lengths[0]) <= 16 * 1024 * 1024
        ):
            return self.respond(400)
        try:
            body = self.rfile.read(int(lengths[0]))
            if len(body) != int(lengths[0]):
                return self.respond(400)
            payload = json.loads(body.decode("utf-8"), object_pairs_hook=unique_object)
            if target in self.server.streams:
                self.server.lake.append(self.server.streams[target], payload)
                return self.respond(204)
            if (
                not isinstance(payload, dict)
                or payload.keys() != {"warehouse", "query"}
                or payload["warehouse"] != self.server.warehouse
            ):
                return self.respond(400)
            rows = self.server.lake.query(payload["query"])
            reply = json.dumps(
                {"success": True, "result": {"rows": rows}},
                default=encode_scalar,
                allow_nan=False,
                separators=(",", ":"),
            ).encode()
        except (ValueError, OverflowError, RecursionError):
            return self.respond(400)
        except Exception:
            # Never relay SQL, catalog paths or row contents in errors.
            return self.respond(500)
        self.respond(200, reply)


def main():
    token = os.environ["TOKEN"]
    warehouse = os.environ.get("WAREHOUSE", "00000000000000000000000000000000_waystone-local")
    if not re.fullmatch(r"[!-~]+", token) or not warehouse.strip():
        raise ValueError("Missing local Basin credentials")
    fields = json.loads(os.environ["SCHEMAS"], object_pairs_hook=unique_object)
    lake = Warehouse(Path(".local/iceberg").resolve(), fields)
    # Serialize local writes and snapshot selection. Never listen outside loopback.
    with HTTPServer(("127.0.0.1", 0), Handler) as server:
        server.lake = lake
        server.warehouse = warehouse
        server.streams = {"/append/" + name: name for name in TABLES}
        server.bearer = ("Bearer " + token).encode()
        print(f"http://127.0.0.1:{server.server_port}", flush=True)
        server.serve_forever()


if __name__ == "__main__":
    main()
