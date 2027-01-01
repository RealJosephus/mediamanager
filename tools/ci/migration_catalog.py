"""Hand a PostgreSQL-backed import back to the original Jellyfin process."""
from contextlib import closing
import json
import os
import sqlite3
import subprocess


def export_native_catalog(instance, schema, *args):
    database = instance / "data/data/jellyfin.db"
    # Successful imports publish only PostgreSQL. Replacing a leftover catalog
    # or dropping its WAL would hide a failed handover.
    for suffix in ("", "-wal", "-shm", "-journal"):
        assert not os.path.lexists(str(database) + suffix), (instance, suffix)
    receipt = json.loads(subprocess.check_output([
        "node", "tools/database/export-jellyfin.ts", "--output", str(database),
        "--schema", schema, "--postgres-url-env", "MEDIAMANAGER_TEST_POSTGRES", *map(str, args)
    ], text=True))
    assert receipt["verified"] and database.is_file(), (instance, schema)
    with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as db:
        assert db.execute("PRAGMA quick_check").fetchall() == [("ok",)], schema
        assert db.execute("SELECT 1 FROM BaseItems LIMIT 1").fetchone(), schema
    return database
