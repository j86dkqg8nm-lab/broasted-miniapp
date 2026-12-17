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

The repository includes an offline decryptor and a separate, authenticated restore Worker:

- \`scripts/d1-restore.mjs\` decrypts and validates the downloaded backup, verifies AES-GCM authentication and (optionally) SHA-256, then writes a local SQL file with owner-only permissions.
- \`scripts/d1-restore-worker/worker.mjs\` is a **separate utility Worker**, not the production ordering Worker. It is bound only to a newly created empty test D1 database. It applies the dump using parameterized D1 prepared statements and \`DB.batch()\`, including binary image/BLOB values without expanding them into oversized SQL text.
- \`scripts/d1-restore-apply.mjs\` checks the authenticated Worker health endpoint, verifies the configured target name against an explicit \`--confirm-target\`, confirms that the target is empty, then uploads the SQL dump over HTTPS.

### Safe isolated restore drill

1. Download the chosen \`.sql.gz.enc\` file from **Broasted Backups** to a trusted machine. Obtain the expected SHA-256 from the successful-backup record if available.
2. Set \`GOOGLE_CLIENT_SECRET\` and \`BOT_TOKEN\` in the local process environment using a secure secret manager. Never put secrets in this repository or send them in chat.
3. Decrypt and validate the backup:

   \`\`\`sh
   node scripts/d1-restore.mjs \\
     --input ./BROASTED_D1_backup.sql.gz.enc \\
     --output ./broasted-restore.sql \\
     --sha256 EXPECTED_SHA256
   \`\`\`

   The \`--sha256\` argument is optional when unavailable; AES-GCM authentication is still mandatory. The tool refuses to overwrite an existing output file.
4. Create a **new, empty, temporary D1 database**. Do not select or reuse the production database:

   \`\`\`sh
   npx wrangler d1 create BROASTED_RESTORE_DRILL
   \`\`\`

   Copy the new database ID into \`database_id\` in \`scripts/d1-restore-worker/wrangler.toml\`. Leave \`database_name\` and \`RESTORE_TARGET_NAME\` set to \`BROASTED_RESTORE_DRILL\`.
5. Generate a random token locally (at least 32 characters), keep it in a secure local environment variable named \`RESTORE_TOKEN\`, and set the same value as a secret on the utility Worker. Do not commit it:

   \`\`\`sh
   npx wrangler secret put RESTORE_TOKEN --config scripts/d1-restore-worker/wrangler.toml
   \`\`\`

6. Deploy only the separate restore utility:

   \`\`\`sh
   npx wrangler deploy --config scripts/d1-restore-worker/wrangler.toml
   \`\`\`

   Copy the HTTPS \`workers.dev\` URL from the deployment output into \`RESTORE_WORKER_URL\` in the local environment.
7. Apply the dump. The explicit target confirmation must match the Worker's configured target name:

   \`\`\`sh
   node scripts/d1-restore-apply.mjs \\
     --sql ./broasted-restore.sql \\
     --confirm-target BROASTED_RESTORE_DRILL
   \`\`\`

   The tool prints the restored table and row counts, SQLite \`quick_check\`, and foreign-key verification result. The Worker refuses to start if the target is not empty. It is protected by a bearer secret and accepts only the expected BROASTED SQL snapshot format.
8. Save the verification result, backup filename, digest, date, and counts. Then delete the temporary utility Worker and temporary D1 database:

   \`\`\`sh
   npx wrangler delete --config scripts/d1-restore-worker/wrangler.toml
   npx wrangler d1 delete BROASTED_RESTORE_DRILL
   \`\`\`

9. Delete the local plaintext SQL file after the drill; it contains application data.

### Important safety limits

- **Never bind this utility Worker to the production D1 database.** The configuration contains a conspicuous placeholder database ID; the local apply tool refuses both the placeholder and the known production D1 ID, and the Worker accepts only the `BROASTED_RESTORE_DRILL` target name. Point it at a newly created temporary database.
- The utility refuses a non-empty database. If any restore phase fails, the target may contain a partial restore: delete and recreate that temporary database before retrying. Do not retry into the partially restored target.
- The current runner intentionally rejects dumps containing more than 999 INSERT operations rather than splitting related rows across separate transactions. This preserves deferred foreign-key checking in one D1 batch. Increase this only with a tested transaction strategy.
- The runner uses D1 prepared statements and \`batch()\`; it does not use Wrangler's unverified \`d1 execute --file\` import path.
- The Worker is not deployed by CI and is not connected to production. Deploy it only for a controlled restore drill, then delete it and its temporary database.
- The restore process is destructive only to the explicitly selected temporary database. It never writes to the production database by default.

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
