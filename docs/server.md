# Server: deploy (Fly.io) and backups

The API in `server/` is FastAPI + SQLite. SQLite is a single file, so run **exactly one machine** with one volume.

## Deploy
```bash
brew install flyctl && fly auth login
cd server
# edit fly.toml: pick a unique `app` name
fly launch --no-deploy --copy-config
fly volumes create data --size 1 --region fra
fly secrets set GOOGLE_CLIENT_ID=<client id> ALLOWED_ORIGINS=https://s3midetnov.github.io
fly deploy
curl https://<app>.fly.dev/healthz
```
Then follow step 6 of `google-auth-setup.md` (set `API_BASE` and the CSP `connect-src`).

## Backups of the SQLite file
1. **Automatic volume snapshots (already on).** Fly snapshots the volume daily; `fly.toml` keeps 14 days
   (`snapshot_retention`). Restore: `fly volumes snapshots list <volume-id>`, then `fly volumes create data --snapshot-id <id>`.
2. **Manual consistent copy (before risky changes, or a monthly off-site copy).** SQLite in WAL mode must be copied with the
   backup command, not `cp`:
   ```bash
   fly ssh console -C "sqlite3 /data/arxivranger.db \".backup '/data/backup.db'\""   # needs sqlite3 in the image, or use python:
   fly ssh console -C "python -c \"import sqlite3;s=sqlite3.connect('/data/arxivranger.db');d=sqlite3.connect('/data/backup.db');s.backup(d)\""
   fly ssh sftp get /data/backup.db ./backup-$(date +%F).db
   ```
3. **Optional, continuous:** [Litestream](https://litestream.io) streaming the DB to S3/Backblaze (seconds of data loss instead of up to a day). Worth adding when sync stores real user data.

What is at stake today: only users + sessions (no user content), so losing the DB means "sign in again". It gets important once sync exists.
