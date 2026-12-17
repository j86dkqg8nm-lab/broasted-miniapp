#!/usr/bin/env node
import { createHash, createDecipheriv } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { pathToFileURL } from "node:url";

const HEADER = Buffer.from("BROASTED-D1-BACKUP-V1\n", "utf8");
const MAX_ENCRYPTED_BYTES = 15 * 1024 * 1024;
const MAX_SQL_BYTES = 12 * 1024 * 1024;

export function validateD1RestoreSql(sql) {
  if (typeof sql !== "string" || !sql.trim()) throw new Error("SQL-дамп пуст.");
  if (!sql.includes("-- BROASTED D1 backup.")) throw new Error("Не найден заголовок SQL-резервной копии BROASTED.");
  if (!sql.includes("PRAGMA defer_foreign_keys=ON;")) throw new Error("В SQL-копии отсутствует совместимый для D1 режим внешних ключей.");
  if (!/^BEGIN TRANSACTION;$/m.test(sql) || !/^COMMIT;$/m.test(sql)) throw new Error("В SQL-копии отсутствуют границы транзакции.");
  if (sql.includes("_cf_KV")) throw new Error("SQL-копия неожиданно содержит внутреннюю таблицу Cloudflare _cf_KV.");
  return { valid: true, bytes: Buffer.byteLength(sql, "utf8") };
}

export function decryptD1Backup(encrypted, { googleClientSecret, botToken, expectedSha256 } = {}) {
  const input = Buffer.from(encrypted);
  if (input.length > MAX_ENCRYPTED_BYTES || input.length <= HEADER.length + 28) throw new Error("Размер зашифрованной копии выходит за допустимые пределы.");
  if (!input.subarray(0, HEADER.length).equals(HEADER)) throw new Error("Неизвестный формат файла резервной копии.");
  if (!googleClientSecret || !botToken) throw new Error("Задайте GOOGLE_CLIENT_SECRET и BOT_TOKEN в окружении.");
  const sha256 = createHash("sha256").update(input).digest("hex");
  if (expectedSha256 && sha256.toLowerCase() !== String(expectedSha256).toLowerCase()) {
    throw new Error("SHA-256 файла не совпадает с ожидаемым значением.");
  }
  const ivStart = HEADER.length;
  const iv = input.subarray(ivStart, ivStart + 12);
  const payload = input.subarray(ivStart + 12);
  if (payload.length < 16) throw new Error("Зашифрованный файл обрезан.");
  const key = createHash("sha256").update(
    "BROASTED-D1-BACKUP-V1|" + googleClientSecret + "|" + botToken, "utf8"
  ).digest();
  const authTag = payload.subarray(payload.length - 16);
  const ciphertext = payload.subarray(0, payload.length - 16);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(authTag);
  const compressed = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  const plain = gunzipSync(compressed, { maxOutputLength: MAX_SQL_BYTES });
  const sql = plain.toString("utf8");
  const validation = validateD1RestoreSql(sql);
  return { sql, sha256, encryptedBytes: input.length, ...validation };
}

function readArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (!["--input", "--output", "--sha256"].includes(key)) throw new Error("Неизвестный аргумент: " + key);
    if (!argv[i + 1] || argv[i + 1].startsWith("--")) throw new Error("Для " + key + " требуется значение.");
    args[key.slice(2)] = argv[++i];
  }
  if (!args.input || !args.output) throw new Error("Использование: node scripts/d1-restore.mjs --input backup.sql.gz.enc --output restore.sql [--sha256 EXPECTED_SHA256]");
  return args;
}

async function main() {
  const args = readArgs(process.argv.slice(2));
  const encrypted = await readFile(args.input);
  const result = decryptD1Backup(encrypted, {
    googleClientSecret: process.env.GOOGLE_CLIENT_SECRET,
    botToken: process.env.BOT_TOKEN,
    expectedSha256: args.sha256
  });
  await writeFile(args.output, result.sql, { mode: 0o600, flag: "wx" });
  process.stdout.write(JSON.stringify({
    verified: true, output: args.output, sha256: result.sha256,
    encryptedBytes: result.encryptedBytes, sqlBytes: result.bytes
  }, null, 2) + "\n");
  process.stdout.write("Дамп расшифрован и проверен. Автоматического подключения к D1 и выполнения SQL нет.\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    process.stderr.write("D1 restore preparation failed: " + String(error?.message || error) + "\n");
    process.exitCode = 1;
  });
}
