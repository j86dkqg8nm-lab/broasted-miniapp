import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../worker/index.js", import.meta.url), "utf8");
const encoded = Buffer.from(source, "utf8").toString("base64");
const workerModule = await import("data:text/javascript;base64," + encoded);
const worker = workerModule.default;

const allowedOrigin = "https://broasted-miniapp-test.pages.dev";
const env = {
  ALLOWED_ORIGIN: allowedOrigin,
  BOT_TOKEN: "runtime-test-token",
  ADMIN_CHAT_ID: "100000001",
  WEBHOOK_SECRET: "runtime-test-webhook-secret",
  PHONE_BOOK: {
    async get() { return null; },
    async put() {},
    async delete() {}
  }
};
const ctx = { waitUntil(promise) { Promise.resolve(promise).catch(() => {}); } };

test("health endpoint reports API availability and secure response headers", async () => {
  const response = await worker.fetch(new Request("https://api.example.test/api/health", {
    headers: { Origin: allowedOrigin }
  }), env, ctx);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    ok: true,
    service: "BROASTED API",
    phoneVerification: true
  });
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), allowedOrigin);
  assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff");
  assert.equal(response.headers.get("Referrer-Policy"), "no-referrer");
});

test("requests from an unapproved browser origin are rejected", async () => {
  const response = await worker.fetch(new Request("https://api.example.test/api/health", {
    headers: { Origin: "https://attacker.invalid" }
  }), env, ctx);
  assert.equal(response.status, 403);
  assert.equal((await response.json()).error, "Origin not allowed");
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), allowedOrigin);
});

test("preflight never grants an untrusted origin access", async () => {
  const response = await worker.fetch(new Request("https://api.example.test/api/health", {
    method: "OPTIONS",
    headers: { Origin: "https://attacker.invalid", "Access-Control-Request-Method": "POST" }
  }), env, ctx);
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), allowedOrigin);
  assert.notEqual(response.headers.get("Access-Control-Allow-Origin"), "https://attacker.invalid");
});

test("admin access endpoint denies a request without valid Telegram initData", async () => {
  const response = await worker.fetch(new Request("https://api.example.test/api/admin/access", {
    method: "POST",
    headers: { Origin: allowedOrigin, "Content-Type": "application/json" },
    body: JSON.stringify({ initData: "" })
  }), env, ctx);
  assert.equal(response.status, 403);
  const body = await response.json();
  assert.equal(body.ok, false);
  assert.match(body.error, /доступ|доступа/i);
});

test("order status callbacks require the clicking Telegram user to be an authorized admin", () => {
  assert.ok(source.includes("if (!orderId || !nextStatus || !access.allowed)"));
  assert.ok(source.includes("Authorize the person who clicked, not merely the chat containing the button."));
  assert.ok(!source.includes("const isConfiguredAdminChat = callbackChatId"));
});

test("Telegram webhook rejects a missing or incorrect secret token", async () => {
  const response = await worker.fetch(new Request("https://api.example.test/api/telegram-webhook", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Telegram-Bot-Api-Secret-Token": "wrong-secret" },
    body: JSON.stringify({ update_id: 1 })
  }), env, ctx);
  assert.equal(response.status, 403);
});


test("order endpoint rejects oversized JSON bodies before parsing or storage access", async () => {
  const oversized = JSON.stringify({ padding: "x".repeat(70 * 1024) });
  const response = await worker.fetch(new Request("https://api.example.test/api/orders", {
    method: "POST",
    headers: { Origin: allowedOrigin, "Content-Type": "application/json" },
    body: oversized
  }), env, ctx);
  assert.equal(response.status, 413);
  assert.match((await response.json()).error, /слишком большой/i);
});


test("admin menu rejects unsafe product IDs and invalid prices", () => {
  assert.ok(source.includes('!/^\\d{1,24}$/.test(String(p?.id ?? ""))'));
  assert.ok(source.includes('!Number.isFinite(Number(p?.p)) || Number(p.p) < 1'));
});

test("scheduled order scan includes courier status for delivery notifications", () => {
  assert.ok(source.includes("status IN ('pending', 'accepted', 'preparing', 'ready', 'courier', 'completed', 'cancelled')"));
  assert.ok(source.includes('telegram-order-status:'));
  assert.ok(source.includes('expectedMarker'));
  assert.ok(source.includes('if (await env.PHONE_BOOK.get(markerKey) === expectedMarker) return true'));
  assert.ok(source.includes('expirationTtl: 30 * 86400'));
});
