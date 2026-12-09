#!/bin/sh
# Run on a second machine: copy the hub's newest snapshot over SSH.
# Usage: pull-backup.sh <ssh-host> [destination-dir]
set -eu
umask 077
host=$1
dest=${2:-$HOME/backups/konishihub}
mkdir -p "$dest"
latest=$(ssh -o BatchMode=yes "$host" 'ls -1 .konishihub/backups/hub-*.db.gz | tail -n 1')
name=$(basename "$latest")
scp -q -o BatchMode=yes "$host:$latest" "$dest/$name.part"
gzip -t "$dest/$name.part"
mv "$dest/$name.part" "$dest/$name"
ls -1 "$dest"/hub-*.db.gz | head -n -30 | xargs -r rm --
# Fail loudly if the server has stopped making snapshots.
fresh=$(date -u -d '2 days ago' +%F)
day=${name#hub-}
day=${day%.db.gz}
[ "$(printf '%s\n%s\n' "$fresh" "$day" | sort | head -n 1)" = "$fresh" ] || { echo "newest snapshot is stale: $name" >&2; exit 1; }
echo "$dest/$name"
