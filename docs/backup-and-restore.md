# BROASTED D1 backup and recovery runbook

## Production database

- D1 database: `BROASTED_HISTORY`
- Database ID: `95778d98-ff3a-446b-826d-77e9c27428d5`
- Worker binding: `HISTORY_DB`
- Production storage backend: `production`

Never put customer data, SQL dumps, API tokens, Telegram tokens, OAuth credentials, or phone numbers in Git.

## Recovery options

### 1. Point-in-time recovery (Cloudflare D1 Time Travel)

D1 Time Travel is enabled automatically for production-backend databases. It provides point-in-time recovery; the available window depends on the Cloudflare plan (currently documented as 7 days on Workers Free and 30 days on Workers Paid).

Before any restore:

1. Stop or pause order writes and administrative changes.
2. Record the current bookmark:
   `npx wrangler d1 time-travel info BROASTED_HISTORY --remote`
3. Identify the desired recovery timestamp and obtain its bookmark.
4. Confirm the target time with the owner and record the current bookmark for rollback.
5. Restore only after explicit approval:
   `npx wrangler d1 time-travel restore BROASTED_HISTORY --remote --bookmark=<BOOKMARK>`
6. Save the returned `previous_bookmark`. It is the recovery point to use if the restore itself must be undone.
7. Verify schema, menu products, images, settings, staff roles, order records, and application reads before reopening order writes.

**Warning:** Time Travel restore overwrites the database in place and loses writes newer than the selected bookmark. Never use it as a casual test against production.

### 2. Independent SQL export

Create a portable SQL dump during a quiet period:

```bash
npx wrangler d1 export BROASTED_HISTORY --remote --output=./backups/broasted-history-$(date -u +%Y%m%dT%H%M%SZ).sql
```

Store the resulting file in an access-controlled backup location outside the application repository. Encrypt it at rest and restrict access because it may contain personal data and operational secrets.

A successful export command is not sufficient by itself: confirm the file exists, record its size and checksum, and periodically perform a restore into a separate, disposable D1 database before considering the backup process proven.

## Current audit snapshot (2026-12-17)

- The production D1 database responded successfully and reports 14 tables.
- Database size reported by Cloudflare: approximately 1.58 MB.
- A full D1 SQL export completed successfully at bookmark:
  `00000085-00000060-00005144-ae6085db14e1d0c90da4ca01917899a2`
- Time Travel bookmark lookup succeeded for timestamps approximately 6 and 8 days before this audit. The database itself was created on 2026-12-09, so this does not establish a full 30-day retention window.
- The SQL export returned a temporary signed download URL. It was not copied into a durable external archive during this audit.
- R2 is not enabled on this Cloudflare account. No independent scheduled SQL archive or restore drill is currently configured.
- No production restore was attempted.

## Readiness status

Time Travel is available and the current bookmark is retrievable. A full export can be generated. However, the independent long-term archive and a separate-database restore rehearsal remain outstanding. Do not describe the disaster-recovery process as fully tested until both are completed.
