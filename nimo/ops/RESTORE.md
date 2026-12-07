# Restoring NimoTavern from a backup

There are two kinds of backup:

| Where | What | Made by |
| --- | --- | --- |
| Cloudflare R2, `r2:nimotavern/nimotavern-*.dump.zst.age` (newest 2) | Everything except media, API keys and chat-backup copies (see `nimo-backup.sh`) | `nimo-backup.sh`, 04:00 |
| `/var/backups/nimotavern/{daily,weekly,monthly}-*.dump` on the server | The whole database, media included | `nimotavern-backup`, 04:15 |

Everything users store is encrypted in their browser, so a backup only holds ciphertext for their files. Restoring
it gives them back exactly what they had, and they unlock it with their own password as usual.

## From a local full dump (preferred when the server disk is fine)

```bash
systemctl stop nimotavern
sudo -u postgres dropdb nimotavern            # only if you are replacing it
sudo -u postgres createdb -O nimotavern nimotavern
sudo -u postgres pg_restore -d nimotavern --no-owner --role=nimotavern /var/backups/nimotavern/daily-XXXX.dump
systemctl start nimotavern
```

## From R2 (when the server is gone)

You need the age private key that matches `/root/.backup/age-recipient.txt`. It is not on the server.

```bash
rclone copy r2:nimotavern/nimotavern-YYYY-MM-DD_0400.dump.zst.age .
age -d -i /path/to/backup-key.txt nimotavern-*.dump.zst.age | zstd -d | tar xf -
# -> db.dump (all tables, blob rows excluded), blobs.copy (kept blob rows), blobs.count, kinds.csv

systemctl stop nimotavern
sudo -u postgres createdb -O nimotavern nimotavern
sudo -u postgres pg_restore -d nimotavern --no-owner --role=nimotavern db.dump
sudo -u postgres psql -d nimotavern -c "\copy blobs (user_id, id, seq, size, data, kind) FROM 'blobs.copy' WITH (FORMAT binary)"
# Storage counters, now that media isn't there:
sudo -u postgres psql -d nimotavern -c "UPDATE users u SET used_bytes = coalesce((SELECT sum(size) FROM blobs b WHERE b.user_id = u.id), 0)"
systemctl start nimotavern
```

Check that the blob count matches `blobs.count` (`SELECT count(*), sum(size) FROM blobs`).

What users notice after an R2 restore: chats, characters, personas, lorebooks, presets and settings are back. Images
(avatars, backgrounds, chat pictures, sprites) and API keys aren't: a browser that still has its local cache keeps
showing its own images, otherwise they're gone and the user adds them again. API keys have to be entered again.
Character cards keep their picture, since the card is the picture.

## The legacy import archive

The 9 accounts imported from the old SillyTavern instance that were never claimed were removed from the server on
2026-12-07. An encrypted copy (same age key) is in `r2:nimotavern/legacy/` and `/var/backups/nimo-legacy/`.
