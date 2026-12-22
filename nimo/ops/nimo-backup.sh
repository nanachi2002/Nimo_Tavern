#!/usr/bin/env bash
# NimoTavern nightly backup -> Cloudflare R2. Keeps exactly the 2 newest backups.
# Installed on the server as /usr/local/sbin/nimo-backup.sh (nimo-backup.timer, 04:00 Toronto).
#
# What it keeps: the whole database EXCEPT media, secrets and copies. Each user's files are encrypted blobs the server
# can't read, so the browser labels them (blobs.kind, see sw/store.js blobKind):
#   d  data: chats, characters, personas, settings, lorebooks, presets...   -> backed up
#   m  media: images, sprites, backgrounds, avatars                          -> skipped
#   s  secrets: secrets.json (API keys)                                       -> skipped
#   c  copies: SillyTavern's own chat backups                                -> skipped
#   NULL: not labelled yet (the owner hasn't logged in since labelling)       -> backed up, so nothing is lost
# Feed pictures (feed_images) are media too: skipped. The published characters themselves are kept.
# Full copies with media stay in the local dumps (nimotavern-backup, /var/backups/nimotavern).
#
# Flow: one consistent snapshot -> pg_dump (everything but blob rows) + COPY of the kept blob rows -> tar -> zstd ->
# age (encrypted to the operator's key; the private key is NOT on this server) -> upload -> verify size -> only then
# delete older copies. Restore steps: nimo/ops/RESTORE.md.
set -euo pipefail

DB=nimotavern
REMOTE=r2:nimotavern
KEEP=2
WORK=/var/backups/nimo
RECIPIENT_FILE=/root/.backup/age-recipient.txt
MIN_BYTES=$((5*1024*1024))          # a backup smaller than this is treated as broken
WARN_BYTES=$((1500*1024*1024))      # warn when a backup grows past 1.5 GB
LOG=/var/log/nimo-backup.log
BLOB_FILTER="data IS NULL OR kind IS NULL OR kind = 'd'"

exec 9>/run/nimo-backup.lock
flock -n 9 || { echo "$(date -Is) another backup is running, exiting" >> "$LOG"; exit 1; }
log() { echo "$(date -Is) $*" | tee -a "$LOG"; }

umask 077
mkdir -p "$WORK"
STAMP=$(date +%Y-%m-%d_%H%M)
NAME="nimotavern-$STAMP.dump.zst.age"
FILE="$WORK/$NAME.partial"
# Scratch space the postgres user can write to (private 0700 dir, removed on exit).
TMP=$(su postgres -c "mktemp -d /var/tmp/nimo-backup.XXXXXX")
cleanup() { rm -rf "$TMP"; rm -f "$WORK"/*.partial; [ -n "${HOLD_PID:-}" ] && kill "$HOLD_PID" 2>/dev/null || true; }
trap 'log "FAILED (line $LINENO) - existing backups in R2 were left untouched"; cleanup' ERR
trap cleanup EXIT
log "start $NAME"

# Hold a transaction open and export its snapshot, so the dump and the blob copy see exactly the same data.
coproc HOLD { su postgres -c "psql -qAtX -v ON_ERROR_STOP=1 -d $DB"; }
HOLD_PID=$HOLD_PID
echo "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SELECT pg_export_snapshot();" >&"${HOLD[1]}"
read -r -t 60 SNAP <&"${HOLD[0]}"
[[ "$SNAP" =~ ^[0-9A-F-]+$ ]] || { log "could not export a snapshot ($SNAP)"; exit 1; }

su postgres -c "pg_dump -d $DB --snapshot=$SNAP -Fc -Z0 --exclude-table-data=blobs --exclude-table-data=feed_images -f $TMP/db.dump"
su postgres -c "psql -qAtX -v ON_ERROR_STOP=1 -d $DB" <<SQL
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET TRANSACTION SNAPSHOT '$SNAP';
\copy (SELECT user_id, id, seq, size, data, kind FROM blobs WHERE $BLOB_FILTER) TO '$TMP/blobs.copy' WITH (FORMAT binary)
\copy (SELECT count(*) AS blobs, coalesce(sum(size), 0) AS bytes FROM blobs WHERE $BLOB_FILTER) TO '$TMP/blobs.count' WITH (FORMAT csv)
\copy (SELECT coalesce(kind, '?') AS kind, count(*) AS blobs, coalesce(sum(size), 0) AS bytes FROM blobs WHERE data IS NOT NULL GROUP BY 1 ORDER BY 1) TO '$TMP/kinds.csv' WITH (FORMAT csv, HEADER)
COMMIT;
SQL
echo "COMMIT;" >&"${HOLD[1]}"; eval "exec ${HOLD[1]}>&-"; wait "$HOLD_PID" 2>/dev/null || true; HOLD_PID=

su postgres -c "pg_restore -l $TMP/db.dump" > /dev/null        # sanity check: the dump is readable
[ -s "$TMP/blobs.copy" ] || { log "blob copy is empty, aborting"; exit 1; }
tar cf - -C "$TMP" db.dump blobs.copy blobs.count kinds.csv | zstd -T2 -6 -q | age -R "$RECIPIENT_FILE" > "$FILE"
SIZE=$(stat -c %s "$FILE")
[ "$SIZE" -ge "$MIN_BYTES" ] || { log "backup too small ($SIZE bytes), aborting"; exit 1; }
[ "$SIZE" -le "$WARN_BYTES" ] || log "WARNING: backup is $((SIZE/1024/1024)) MB (> $((WARN_BYTES/1024/1024)) MB)"
log "kept $(cut -d, -f1 "$TMP/blobs.count") blobs ($(( $(cut -d, -f2 "$TMP/blobs.count") / 1024 / 1024 )) MB before compression); by kind: $(tail -n +2 "$TMP/kinds.csv" | tr '\n' ' ')"
mv "$FILE" "$WORK/$NAME"
# DRY_RUN=1: build and check the backup, keep it in $WORK, don't touch R2.
[ "${DRY_RUN:-}" = 1 ] && { log "dry run: kept $WORK/$NAME, R2 untouched"; exit 0; }

rclone copyto "$WORK/$NAME" "$REMOTE/$NAME" --retries 5 --low-level-retries 10
REMOTE_SIZE=$(rclone size "$REMOTE/$NAME" --json | sed -E 's/.*"bytes":([0-9]+).*/\1/')
[ "$REMOTE_SIZE" = "$SIZE" ] || { log "size mismatch local=$SIZE remote=$REMOTE_SIZE"; exit 1; }
log "uploaded and verified $NAME ($((SIZE/1024/1024)) MB)"

mapfile -t ALL < <(rclone lsf "$REMOTE" --files-only | grep -E '^nimotavern-.*\.dump\.zst\.age$' | sort)
COUNT=${#ALL[@]}
if [ "$COUNT" -gt "$KEEP" ]; then
  for f in "${ALL[@]:0:$((COUNT-KEEP))}"; do
    rclone deletefile "$REMOTE/$f"
    log "deleted old backup $f"
  done
fi
rm -f "$WORK/$NAME"
log "done. R2 now holds: $(rclone lsf "$REMOTE" --files-only | tr '\n' ' ')"
