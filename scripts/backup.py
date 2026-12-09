#!/usr/bin/env python3
"""Snapshot the hub database into a dated, compressed, owner-only file.

Safe while the server is running. HUB_DB and HUB_BACKUP_DIR override the
default paths; the newest 14 snapshots are kept.
"""
import gzip, os, shutil, sqlite3, sys, time
from pathlib import Path

home = Path.home() / ".konishihub"
db = Path(os.environ.get("HUB_DB", home / "hub.db"))
out = Path(os.environ.get("HUB_BACKUP_DIR", home / "backups"))
os.umask(0o077)
out.mkdir(parents=True, exist_ok=True)
tmp = out / "snapshot.tmp"
tmp.unlink(missing_ok=True)

src = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
dst = sqlite3.connect(tmp)
src.backup(dst)
result = dst.execute("pragma integrity_check").fetchone()[0]
dst.close()
src.close()
if result != "ok":
    sys.exit(f"snapshot failed integrity check: {result}")

final = out / f"hub-{time.strftime('%Y-%m-%d', time.gmtime())}.db.gz"
part = out / "snapshot.gz.tmp"
with open(tmp, "rb") as f, gzip.open(part, "wb") as z:
    shutil.copyfileobj(f, z)
part.replace(final)
tmp.unlink()
for old in sorted(out.glob("hub-*.db.gz"))[:-14]:
    old.unlink()
print(final)
