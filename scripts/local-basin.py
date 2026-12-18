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
import sqlite3
import sys
import time
from datetime import date, datetime, timezone
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import pyarrow as pa
import pyarrow.compute as pc
from datafusion import SQLOptions, SessionConfig, SessionContext, udf
from pyiceberg.catalog.sql import SqlCatalog

TABLES = {"events", "identity_facts", "identities", "links", "denials", "repeats", "facts", "datasets"}
ARRIVED = "__ingest_ts"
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


# Match the Basin JSON extension's scalar union. Nested containers stay encoded
# so they can be returned as cells or passed to a subsequent JSON accessor.
JSON_TYPES = {
    "null": pa.null(), "bool": pa.bool_(), "int": pa.int64(), "float": pa.float64(),
    "str": pa.string(), "array": pa.string(), "object": pa.string(),
}
JSON_UNION = pa.sparse_union([pa.field(name, kind) for name, kind in JSON_TYPES.items()])
JSON_FUNCTIONS = {
    "json_get": JSON_UNION,
    "json_get_json": pa.string(),
    "json_contains": pa.bool_(),
    "json_as_text": pa.string(),
    **{"json_get_" + name: JSON_TYPES[name] for name in ("str", "int", "float", "bool")},
}
MISSING = object()


def lookup(payload, path):
    try:
        value = json.loads(payload)
        for key in path:
            if isinstance(value, dict):
                value = value[key]
            elif isinstance(value, list) and re.fullmatch(r"-?[0-9]+", key):
                value = value[int(key)]
            else:
                return MISSING
        return value
    except (LookupError, ValueError, RecursionError):
        return MISSING


def extract(name, payload, *path):
    if payload is None or None in path:
        return None
    value = lookup(payload, path)
    if name == "json_contains":
        return value is not MISSING
    if value is MISSING or value is None:
        return None
    if name == "json_get_int":
        if type(value) is float and value.is_integer():
            value = int(value)
        return value if type(value) is int and -(2**63) <= value < 2**63 else None
    if name == "json_get_float":
        return value if valid("float64", value) else None
    if name == "json_get_bool":
        return value if type(value) is bool else None
    if name == "json_get_str":
        return value if type(value) is str else None
    if name == "json_get_json" or (name == "json_as_text" and type(value) is not str):
        return json.dumps(value, separators=(",", ":"), ensure_ascii=False)
    return value


def json_union(values):
    kinds = {type(None): 0, bool: 1, int: 2, float: 3, str: 4, list: 5, dict: 6}
    ids = [kinds[type(value)] for value in values]
    columns = [[None] * len(values) for _ in JSON_TYPES]
    for i, (value, tag) in enumerate(zip(values, ids, strict=True)):
        columns[tag][i] = json.dumps(value, separators=(",", ":")) if tag >= 5 else value
    return pa.UnionArray.from_sparse(
        pa.array(ids, type=pa.int8()),
        [pa.array(col, type=kind) for col, kind in zip(columns, JSON_TYPES.values(), strict=True)],
        list(JSON_TYPES),
    )


def json_getter(name, arity, alias):
    result = JSON_FUNCTIONS[name]

    def evaluate(*arrays):
        rows = zip(*(a.to_pylist() for a in arrays), strict=True)
        values = [extract(name, *row) for row in rows]
        return json_union(values) if name == "json_get" else pa.array(values, type=result)

    return udf(evaluate, [pa.string()] * arity, result, "immutable", alias)


# The Python DataFusion API requires one fixed input signature per UDF name.
# Specialize by argument count using the already-scoped, generated SQL. Ignore
# delimiters inside quoted identifiers/literals and calls nested in arguments.
TOKENS = re.compile(r"""'(?:[^']|'')*'|"(?:[^"]|"")*"|\b\w+\b(?=\s*\()|[(),]""")


def register_json(context, sql):
    stack = []
    functions = {}
    replacements = {}
    candidate = None
    for match in TOKENS.finditer(sql):
        token = match[0].lower()
        if token == "(":
            stack.append([candidate, 1])
        elif token == "," and stack:
            stack[-1][1] += 1
        elif token == ")" and stack:
            call, arity = stack.pop()
            if call:
                name = call[0].lower()
                # A nested get is another JSON accessor's input. Pass the raw
                # document instead of implicitly casting Arrow's union to text.
                if name == "json_get" and stack and stack[-1][0] and stack[-1][1] == 1:
                    name = "json_get_json"
                alias = name if arity == 2 else f"{name}_{arity}"
                functions[alias] = (name, arity)
                replacements[call.start()] = alias
        candidate = match if token in JSON_FUNCTIONS else None
    for alias, (name, arity) in functions.items():
        context.register_udf(json_getter(name, arity, alias))
    return TOKENS.sub(lambda m: replacements.get(m.start(), m[0]), sql)


def result_rows(table):
    # Arrow's Python datetime conversion cannot represent nanosecond values.
    # String formatting in Arrow itself retains all nine digits without pandas.
    for i, field in enumerate(table.schema):
        if pa.types.is_timestamp(field.type) and field.type.unit == "ns":
            column = pc.replace_substring(table.column(i).cast(pa.string()), " ", "T")
            table = table.set_column(i, field.name, column)
    return table.to_pylist()


class Warehouse:
    def __init__(self, root, schemas, delay_ms):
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
                # Cloudflare adds the arrival time to every row it stores, so
                # two deliveries of one row are never identical.
                + [pa.field(ARRIVED, pa.timestamp("us", tz="UTC"))]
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
            if ARRIVED not in current.schema().column_names:
                with current.update_schema() as update:
                    update.union_by_name(schema)
            if not schema.equals(current.schema().as_arrow()):
                raise ValueError(f"Existing local Iceberg schema differs for {table}")

        # Keep acknowledged sends across Alchemy restarts. Replaying a crash
        # between an Iceberg append and queue deletion is at-least-once.
        self.delay_ms = delay_ms
        self.queue = sqlite3.connect(root / "pending.db")
        self.queue.execute("CREATE TABLE IF NOT EXISTS pending (due INTEGER, stream TEXT, body BLOB)")

    def accept(self, table, rows, body):
        if not isinstance(rows, list) or not rows:
            raise ValueError("Expected a nonempty stream batch")
        due = time.time_ns() // 1_000_000 + self.delay_ms
        with self.queue:
            self.queue.execute("INSERT INTO pending VALUES (?, ?, ?)", (due, table, body))

    def commit_ready(self):
        now = time.time_ns() // 1_000_000
        for key, table, body in self.queue.execute(
            "SELECT rowid, stream, body FROM pending WHERE due <= ? ORDER BY rowid LIMIT 16", (now,)
        ):
            fields = self.fields[table]
            rows = json.loads(body)
            # Schema rejection happens after acceptance, independently per row.
            valid_rows = [
                row for row in rows if isinstance(row, dict) and row.keys() == fields.keys()
                and all(valid(kind, row[name]) for name, kind in fields.items())
            ]
            if dropped := len(rows) - len(valid_rows):
                print(f"Local Basin rejected {dropped} invalid {table} rows", file=sys.stderr)
            if valid_rows:
                arrived = datetime.now(timezone.utc)
                valid_rows = [{**row, ARRIVED: arrived} for row in valid_rows]
                batch = pa.Table.from_pylist(valid_rows, schema=self.schemas[table])
                self.catalog.load_table(("waymark", table)).append(batch)
            with self.queue:
                self.queue.execute("DELETE FROM pending WHERE rowid = ?", (key,))

    def query(self, sql):
        if not isinstance(sql, str) or not re.match(r"\s*(SELECT|WITH)\b", sql, re.I):
            raise ValueError("Expected a read query")
        context = SessionContext(SessionConfig().with_information_schema(False))
        context.sql("CREATE SCHEMA waymark").collect()
        sql = register_json(context, sql)
        # Basin's clock is fixed per query and quantized to 10 ms.
        instant = pa.array([time.time_ns() // 10_000_000 * 10_000_000], type=pa.timestamp("ns"))
        context.register_udf(udf(lambda: instant, [], instant.type, "stable", "now"))
        # Bind the latest committed snapshots for each query, including schema-only tables.
        for name in self.schemas:
            table = self.catalog.load_table(("waymark", name))
            data = table.scan().to_arrow()
            batches = data.to_batches() or [pa.RecordBatch.from_pylist([], schema=data.schema)]
            context.register_record_batches("waymark." + name, [batches])
        return result_rows(context.sql(sql, options=READ_ONLY).to_arrow_table())


def encode_scalar(value):
    if isinstance(value, date):
        return value.isoformat()
    raise ValueError("Unsupported SQL result")


class BasinServer(HTTPServer):
    def service_actions(self):
        # Serve requests and commit on one thread so each query sees snapshots.
        try:
            self.lake.commit_ready()
        except Exception:
            # Keep the send queued and never log SQL or row contents.
            print("Local Basin commit failed, retrying", file=sys.stderr)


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
            or int(lengths[0]) <= 0
        ):
            return self.respond(400)
        length = int(lengths[0])
        if length > 16 * 1024 * 1024:
            return self.respond(413)
        try:
            # Drain the bounded request before responding, otherwise the client
            # can see a broken pipe instead of a stream limit error.
            body = self.rfile.read(length)
            if len(body) != length:
                return self.respond(400)
            if target in self.server.streams and length > 5_000_000:
                return self.respond(413)
            payload = json.loads(body.decode("utf-8"), object_pairs_hook=unique_object)
            if target in self.server.streams:
                self.server.lake.accept(self.server.streams[target], payload, body)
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
    lake = Warehouse(Path(".local/iceberg").resolve(), fields, int(os.environ["COMMIT_DELAY_MS"]))
    # Serialize local writes and snapshot selection. Never listen outside loopback.
    with BasinServer(("127.0.0.1", 0), Handler) as server:
        server.lake = lake
        server.warehouse = warehouse
        server.streams = {"/append/" + name: name for name in TABLES}
        server.bearer = ("Bearer " + token).encode()
        print(f"http://127.0.0.1:{server.server_port}", flush=True)
        server.serve_forever()


if __name__ == "__main__":
    main()
