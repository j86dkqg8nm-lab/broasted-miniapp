import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const worker = await readFile(new URL("../worker/index.js", import.meta.url), "utf8");

function loadSqlHelpers() {
  const identifierStart = worker.indexOf("function googleDriveSqlIdentifier");
  const folderStart = worker.indexOf("async function googleDriveEnsureD1BackupFolder", identifierStart);
  const buildStart = worker.indexOf("async function googleDriveBuildD1Sql", folderStart);
  const backupStart = worker.indexOf("async function googleDriveD1Backup", buildStart);
  assert.ok(identifierStart >= 0 && folderStart > identifierStart && buildStart > folderStart && backupStart > buildStart);
  const source = worker.slice(identifierStart, folderStart) + worker.slice(buildStart, backupStart) +
    "\nglobalThis.__sql = { googleDriveSqlIdentifier, googleDriveSqlLiteral, googleDriveBuildD1Sql };";
  const context = vm.createContext({ TextEncoder, ArrayBuffer, Uint8Array });
  vm.runInContext(source, context);
  return context.__sql;
}

test("D1 SQL literal safely serializes strings, numbers, nulls and binary values", () => {
  const { googleDriveSqlLiteral, googleDriveSqlIdentifier } = loadSqlHelpers();
  assert.equal(googleDriveSqlLiteral("O'Reilly"), "'O''Reilly'");
  assert.equal(googleDriveSqlLiteral(42), "42");
  assert.equal(googleDriveSqlLiteral(null), "NULL");
  assert.equal(googleDriveSqlLiteral(new Uint8Array([0, 15, 255])), "X'000fff'");
  assert.equal(googleDriveSqlIdentifier('odd"name'), '"odd""name"');
});

test("D1 snapshot includes table schema and rows but excludes Cloudflare internal KV table", async () => {
  const { googleDriveBuildD1Sql } = loadSqlHelpers();
  const schema = [
    { type: "table", name: "sample", sql: 'CREATE TABLE "sample" (id INTEGER PRIMARY KEY, label TEXT, payload BLOB)' },
    { type: "table", name: "_cf_KV", sql: 'CREATE TABLE "_cf_KV" (key TEXT)' },
    { type: "index", name: "sample_label", sql: 'CREATE INDEX "sample_label" ON "sample"(label)' }
  ];
  const env = {
    HISTORY_DB: {
      prepare(sql) {
        return {
          async all() {
            if (sql.includes("sqlite_master")) return { results: schema };
            if (sql === 'SELECT * FROM "sample"') {
              return { results: [{ id: 7, label: "Bob's order", payload: new Uint8Array([1, 2]).buffer }] };
            }
            throw new Error("Unexpected SQL: " + sql);
          }
        };
      }
    }
  };
  const result = await googleDriveBuildD1Sql(env);
  assert.equal(result.tableCount, 1);
  assert.equal(result.rowCount, 1);
  assert.match(result.sql, /CREATE TABLE "sample"/);
  assert.match(result.sql, /'Bob''s order'/);
  assert.match(result.sql, /X'0102'/);
  assert.match(result.sql, /CREATE INDEX "sample_label"/);
  assert.doesNotMatch(result.sql, /_cf_KV/);
  assert.match(result.sql, /COMMIT;/);
});

test("daily D1 backup is encrypted, verified by readback, and retention runs only after verification", () => {
  assert.match(worker, /new CompressionStream\("gzip"\)/);
  assert.match(worker, /name: "AES-GCM"/);
  assert.match(worker, /googleDriveD1Backup\(env\)/);
  const verify = worker.indexOf('if (downloadedSha256 !== sha256)');
  const retention = worker.indexOf("const retentionQuery", verify);
  assert.ok(verify >= 0 && retention > verify, "old backups must not be deleted before new backup verification");
  assert.match(worker, /d1-backup-last-success/);
  assert.match(worker, /now - lastSuccessAt >= 24 \* 60 \* 60 \* 1000/);
});

test("daily scheduler detects the encrypted OAuth refresh token in D1", () => {
  const scheduler = worker.slice(worker.indexOf("async scheduled(controller"), worker.indexOf("// Keep an off-site Excel snapshot"));
  assert.match(scheduler, /FROM google_drive_oauth WHERE key = \?/);
  assert.match(scheduler, /bind\("refresh-token"\)/);
  assert.match(scheduler, /refreshTokenRow \|\| refreshTokenFallback/);
});

test("D1 restore dump defers foreign-key checks inside the import transaction", async () => {
  const { googleDriveBuildD1Sql } = loadSqlHelpers();
  const env = {
    HISTORY_DB: {
      prepare(sql) {
        return {
          async all() {
            if (sql.includes("sqlite_master")) return { results: [
              { type: "table", name: "parent", sql: 'CREATE TABLE "parent" (id INTEGER PRIMARY KEY)' },
              { type: "table", name: "child", sql: 'CREATE TABLE "child" (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parent(id))' }
            ] };
            if (sql === 'SELECT * FROM "parent"') return { results: [{id:1}] };
            if (sql === 'SELECT * FROM "child"') return { results: [{id:2,parent_id:1}] };
            throw new Error("Unexpected SQL: " + sql);
          }
        };
      }
    }
  };
  const result = await googleDriveBuildD1Sql(env);
  assert.match(result.sql, /PRAGMA defer_foreign_keys=ON;/);
  assert.doesNotMatch(result.sql, /PRAGMA foreign_keys=/);
});
