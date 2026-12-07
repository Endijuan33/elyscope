#!/usr/bin/env bash
# Hourly SQLite backup of the Elyscope database. Run by elyscope-backup.timer as
# the elyscope user. It copies ONLY the database (journal, ledger, settlements):
# never .env, never a key. Safe while the services run (SQLite online backup).
#
# Keeps every hourly copy for 24 hours and one copy per day for 14 days.
set -euo pipefail

DB=/opt/elyscope-core/data/elyscope.sqlite
DIR=/opt/elyscope-core/data/backups
umask 077
mkdir -p "$DIR"

stamp=$(date -u +%Y%m%d-%H%M)
tmp="$DIR/.elyscope-$stamp.sqlite"
sqlite3 "$DB" ".timeout 10000" ".backup '$tmp'"
if [ "$(sqlite3 "$tmp" 'pragma integrity_check;')" != "ok" ]; then
  echo "backup integrity check failed, kept nothing" >&2
  rm -f "$tmp"
  exit 1
fi
gzip -9 -c "$tmp" > "$DIR/elyscope-$stamp.sqlite.gz"
rm -f "$tmp"

# Retention: hourly copies for 24 h; after that only the first copy of each day, for 14 days.
find "$DIR" -maxdepth 1 -name 'elyscope-*.sqlite.gz' -mmin +1440 -print | sort | while read -r f; do
  day=$(basename "$f" | sed -E 's/^elyscope-([0-9]{8})-.*/\1/')
  first=$(ls "$DIR"/elyscope-"$day"-*.sqlite.gz 2>/dev/null | sort | head -n 1)
  [ "$f" = "$first" ] || rm -f "$f"
done
find "$DIR" -maxdepth 1 -name 'elyscope-*.sqlite.gz' -mtime +14 -delete
echo "backup ok: $DIR/elyscope-$stamp.sqlite.gz ($(du -h "$DIR/elyscope-$stamp.sqlite.gz" | cut -f1))"
