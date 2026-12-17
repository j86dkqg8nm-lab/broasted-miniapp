# Google Drive D1 backups

## What the Worker does

When the existing Google Drive OAuth connection is active, the scheduled Worker creates a full logical SQL snapshot of the user tables in D1 once every 24 hours. It includes table definitions, rows, indexes, triggers, views, and SQLite AUTOINCREMENT sequence values. Cloudflare's internal \`_cf_KV\` table is excluded.

The SQL is gzip-compressed and encrypted with AES-256-GCM before upload. The encrypted file is placed in the Drive folder **Broasted Backups** with a timestamped name:

\`BROASTED_D1_<UTC timestamp>.sql.gz.enc\`

After upload, the Worker downloads the exact Drive file and compares its SHA-256 digest with the local encrypted payload. Only after this read-back verification does it apply retention and remove backups older than the newest 30. If listing old backups fails, deletion is skipped; it does not invalidate the verified new backup.

The Worker retries a failed backup no more than once per hour and sends a Telegram warning to administrators (at most once per UTC day). A successful backup is recorded in KV with its file ID, size, table/row counts, and digest.

## Encryption and recovery

The binary file layout is:

1. UTF-8 header \`BROASTED-D1-BACKUP-V1\\n\`
2. 12-byte random AES-GCM IV
3. AES-GCM ciphertext followed by its 16-byte authentication tag (the compressed SQL)

The AES-256 key is derived as:

\`SHA-256(UTF8("BROASTED-D1-BACKUP-V1|" + GOOGLE_CLIENT_SECRET + "|" + BOT_TOKEN))\`

Keep the Google OAuth client secret and Telegram bot token secure and retain the exact values needed for each backup generation. Rotating either secret makes older backups encrypted with the previous values unreadable unless those old values have been securely retained. Never put either secret into this repository or into the Drive backup folder.

## Restore procedure

The repository includes \`scripts/d1-restore.mjs\`. It decrypts a downloaded backup, checks its AES-GCM authentication tag, optionally checks the expected SHA-256, decompresses it, validates the D1 SQL header and transaction markers, and writes a local SQL file with owner-only permissions. It never connects to Cloudflare and never executes SQL itself.

1. Download the chosen \`.sql.gz.enc\` file from **Broasted Backups** to a trusted machine.
2. Obtain the expected SHA-256 from the successful-backup record if available. Keep secrets out of shell history and do not send them in chat.
3. Set \`GOOGLE_CLIENT_SECRET\` and \`BOT_TOKEN\` in the local process environment using your secure secret manager.
4. Decrypt and validate the file:

   \`\`\`sh
   node scripts/d1-restore.mjs \\
     --input ./BROASTED_D1_backup.sql.gz.enc \\
     --output ./broasted-restore.sql \\
     --sha256 EXPECTED_SHA256
   \`\`\`

   The \`--sha256\` argument is optional when unavailable; AES-GCM authentication is still mandatory. The tool refuses to overwrite an existing output file.
5. Create a separate temporary D1 database. Do not use the production database for a drill.
6. Apply the SQL only to that temporary database. **Important: the Wrangler command below is a possible operator workflow, but it was not the method used in the successful drill and has not been independently validated for this backup format. Do not treat it as a tested restore procedure.**

   \`\`\`sh
   npx wrangler d1 execute BROASTED_RESTORE_DRILL --remote --file=./broasted-restore.sql
   \`\`\`

   The successful 2026-12-17 drill used a temporary, isolated Worker with a binding to the temporary D1 database. The Worker parsed the dump's INSERT statements, converted them to parameterized prepared statements (including large BLOB/image values), and applied them with the D1 \`.batch()\` API. It did not use the Wrangler \`--file\` path. The temporary Worker/helper was removed after the drill; it is not a permanent production endpoint or a maintained restore command.

   If the Wrangler import rejects a statement, pragma, or large value, stop. Do not try the import against production and do not remove SQL pragmas or constraints blindly. Use an isolated restore harness that applies parameterized statements through D1's API and preserve the original dump unchanged.
7. Verify table names, table/row counts, indexes, \`PRAGMA quick_check\` and \`PRAGMA foreign_key_check\`. Compare the results with the source database's backup metadata.
8. Record the test date, backup filename, digest, table/row counts, and verification result. Delete the temporary database only after the record is saved.
9. Securely delete the local plaintext SQL file after the drill. It contains application data.

**Never run the restore command against the production D1 database as a test.** A restore is a destructive replacement operation if applied to a populated target.

## First restore drill record

A successful isolated restore drill was completed on 2026-12-17 using \`BROASTED_D1_2026-12-17T09-12-20-658Z.sql.gz.enc\`.

- SHA-256: \`14a4f57253588f8d15e367f17a3413f6a0811b8300b135d3dc76233324de3a5b\`
- User tables restored: 14
- Rows restored: 49
- Indexes restored: 2
- Schema comparison with production: exact match
- SQLite quick check: \`ok\`
- Foreign-key violations: 0
- Temporary database: deleted after verification
- Production Worker: restored to the permanent main-branch code

This verifies the backup/decryption/restore path against a separate D1 database. It does not mean production has been restored or changed.

## Operational notes

- The schedule is driven by the existing Worker Cron Trigger; no additional paid storage service is required.
- The backup runs only when the existing Google Drive OAuth connection and required Worker bindings are available.
- Current Worker limits are enforced: the uncompressed SQL snapshot is limited to 12 MiB and the encrypted file to 15 MiB. If the database grows beyond these limits, implement a streaming export before increasing the cap.
- D1 Time Travel remains an additional short-term recovery option; Google Drive provides the independent off-site copy.
