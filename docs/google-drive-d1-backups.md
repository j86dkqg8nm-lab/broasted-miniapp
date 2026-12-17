# Google Drive D1 backups

## What the Worker does

When the existing Google Drive OAuth connection is active, the scheduled Worker creates a full logical SQL snapshot of the user tables in D1 once every 24 hours. It includes table definitions, rows, indexes, triggers, views, and SQLite AUTOINCREMENT sequence values. Cloudflare's internal `_cf_KV` table is excluded.

The SQL is gzip-compressed and encrypted with AES-256-GCM before upload. The encrypted file is placed in the Drive folder **Broasted Backups** with a timestamped name:

`BROASTED_D1_<UTC timestamp>.sql.gz.enc`

After upload, the Worker downloads the exact Drive file and compares its SHA-256 digest with the local encrypted payload. Only after this read-back verification does it apply retention and remove backups older than the newest 30. If listing old backups fails, deletion is skipped; it does not invalidate the verified new backup.

The Worker retries a failed backup no more than once per hour and sends a Telegram warning to administrators (at most once per UTC day). A successful backup is recorded in KV with its file ID, size, table/row counts, and digest.

## Encryption and recovery

The binary file layout is:

1. UTF-8 header `BROASTED-D1-BACKUP-V1\n`
2. 12-byte random AES-GCM IV
3. AES-GCM ciphertext (the compressed SQL)

The AES-256 key is derived as:

`SHA-256(UTF8("BROASTED-D1-BACKUP-V1|" + GOOGLE_CLIENT_SECRET + "|" + BOT_TOKEN))`

Keep the Google OAuth client secret and Telegram bot token secure and retain the exact values needed for each backup generation. Rotating either secret makes older backups encrypted with the previous values unreadable unless those old values have been securely retained. Never put either secret into this repository or into the Drive backup folder.

To recover, download the encrypted file, verify its SHA-256 against the Drive file description/backup status, parse the header, derive the key using the matching secret values, decrypt with AES-GCM, and gzip-decompress the result. The resulting SQL file is a complete logical snapshot.

## Mandatory restore drill

1. Create a separate temporary D1 database. Do not use the production database for a drill.
2. Decrypt and decompress one recent backup.
3. Execute the SQL against the temporary database using the Cloudflare D1 import/execute workflow.
4. Verify expected tables, indexes, menu records, settings, and row counts. Confirm the database can be queried.
5. Record the test date, backup filename, digest, and verification result.
6. Delete the temporary database only after the drill has been documented.

A backup file being present and passing a byte-for-byte read-back digest proves upload integrity, not that a restore has been completed. The first restore drill must be done against a separate database before describing the backup system as fully recovery-tested.

## Operational notes

- The schedule is driven by the existing Worker Cron Trigger; no additional paid storage service is required.
- The backup runs only when the existing Google Drive OAuth connection and required Worker bindings are available.
- Current Worker limits are enforced: the uncompressed SQL snapshot is limited to 12 MiB and the encrypted file to 15 MiB. If the database grows beyond these limits, implement a streaming export before increasing the cap.
- D1 Time Travel remains an additional short-term recovery option; Google Drive provides the independent off-site copy.
