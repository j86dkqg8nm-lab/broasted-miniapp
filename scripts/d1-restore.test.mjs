import test from "node:test";
import assert from "node:assert/strict";
import { createHash, createCipheriv, randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";
import { decryptD1Backup, validateD1RestoreSql } from "./d1-restore.mjs";

const secret = "test-google-client-secret";
const botToken = "123456:test-bot-token";
const sql = [
  "-- BROASTED D1 backup. Encrypted before upload to Google Drive.",
  "-- Restore only into a separate test database first.",
  "PRAGMA defer_foreign_keys=ON;",
  "BEGIN TRANSACTION;",
  'CREATE TABLE "sample" (id INTEGER PRIMARY KEY, label TEXT);',
  'INSERT INTO "sample" ("id","label") VALUES (1,\\'O\\'\\'Reilly, pizza; night\\');',
  "COMMIT;",
  ""
].join("\n");

function encryptFixture(plainSql = sql) {
  const key = createHash("sha256").update("BROASTED-D1-BACKUP-V1|" + secret + "|" + botToken).digest();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const compressed = gzipSync(Buffer.from(plainSql, "utf8"));
  const encrypted = Buffer.concat([cipher.update(compressed), cipher.final(), cipher.getAuthTag()]);
  return Buffer.concat([Buffer.from("BROASTED-D1-BACKUP-V1\n"), iv, encrypted]);
}

test("decrypts and validates an AES-GCM D1 backup", () => {
  const backup = encryptFixture();
  const sha256 = createHash("sha256").update(backup).digest("hex");
  const result = decryptD1Backup(backup, {
    googleClientSecret: secret, botToken, expectedSha256: sha256
  });
  assert.equal(result.valid, true);
  assert.equal(result.sql, sql);
  assert.equal(result.sha256, sha256);
  assert.ok(result.bytes > 0);
});

test("rejects a wrong digest and tampered ciphertext", () => {
  const backup = encryptFixture();
  assert.throws(() => decryptD1Backup(backup, {
    googleClientSecret: secret, botToken, expectedSha256: "0".repeat(64)
  }), /SHA-256/);
  const tampered = Buffer.from(backup);
  tampered[tampered.length - 1] ^= 1;
  assert.throws(() => decryptD1Backup(tampered, {
    googleClientSecret: secret, botToken
  }));
});

test("rejects SQL that is not a full D1 restore snapshot", () => {
  assert.throws(() => validateD1RestoreSql("SELECT 1;"), /заголовок/);
  assert.throws(() => validateD1RestoreSql(sql.replace("PRAGMA defer_foreign_keys=ON;\\n", "")), /внешних ключей/);
  assert.throws(() => validateD1RestoreSql(sql + "-- _cf_KV internal table"), /_cf_KV/);
});

test("rejects missing encryption secrets", () => {
  assert.throws(() => decryptD1Backup(encryptFixture(), { botToken }), /GOOGLE_CLIENT_SECRET/);
});
