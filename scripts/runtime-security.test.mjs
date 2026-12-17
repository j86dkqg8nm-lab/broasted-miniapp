import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../worker/index.js", import.meta.url), "utf8");
const appSource = readFileSync(new URL("../app.js", import.meta.url), "utf8");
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

test("staff permissions preserve admin seller-management and add full owners", () => {
  const contactsStart = source.indexOf('if (pathname === "/api/admin/contacts")');
  const contactsEnd = source.indexOf('if (pathname === "/api/admin/stock")', contactsStart);
  assert.ok(contactsStart >= 0 && contactsEnd > contactsStart);
  const contacts = source.slice(contactsStart, contactsEnd);
  assert.match(contacts, /requestedRole !== "seller"/);
  assert.match(contacts, /!access\.owner && target\.role !== "seller"/);
  assert.match(contacts, /target\.role !== "seller"/);
  assert.match(contacts, /Администратор может изменять подписи только продавцов/);
  assert.match(contacts, /const target = isPrimaryOwner \? \{ role: "owner" \}/);
  assert.match(contacts, /role === "owner"/);
  assert.match(contacts, /Главного владельца нельзя удалить/);
  assert.match(contacts, /Главного владельца нельзя изменить/);
  assert.match(source, /const isOwner = Boolean\(row && row\.role === "owner"\)/);
  assert.match(source, /primaryOwner: !!access\.primaryOwner/);
  assert.match(source, /owner: item\.role === "owner", primaryOwner: false/);

  const frontend = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  assert.doesNotMatch(frontend, /1141130113/);
  assert.match(frontend, /canManageTarget=!self&&!item\.primaryOwner&&\(isOwner\|\|\(isAdmin&&item\.role==="seller"\)\)/);
  assert.match(frontend, /item\.role==="owner"\?"Владелец"/);
  assert.match(frontend, /ownerRoleOption\.hidden=!result\.owner/);
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  assert.match(html, /option value="owner" data-owner-role/);
});

test("admin Telegram role schema is created and safely migrated for existing databases", () => {
  const start = source.indexOf("async function ensureAdminTelegramSchema(env)");
  const end = source.indexOf("\nasync function getAdminAccess", start);
  const helper = source.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.match(helper, /role TEXT NOT NULL DEFAULT 'admin'/);
  assert.match(helper, /PRAGMA table_info\(admin_telegram_ids\)/);
  assert.match(helper, /ALTER TABLE admin_telegram_ids ADD COLUMN role TEXT NOT NULL DEFAULT 'admin'/);
  assert.match(helper, /duplicate column/i);
});

test("order status callbacks require the clicking Telegram user to be an authorized admin", () => {
  assert.ok(source.includes("if (!orderId || !nextStatus || !access.allowed)"));
  assert.ok(source.includes("Authorize the person who clicked, not merely the chat containing the button."));
  assert.ok(!source.includes("const isConfiguredAdminChat = callbackChatId"));
});

test("non-admin members of the configured admin chat cannot change order status", async () => {
  const reads = [];
  const testEnv = {
    ...env,
    PHONE_BOOK: {
      async get(key) { reads.push(String(key)); return null; },
      async put() {},
      async delete() {}
    }
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ ok: true, result: true }), {
    status: 200,
    headers: { "Content-Type": "application/json" }
  });
  try {
    const response = await worker.fetch(new Request("https://api.example.test/api/telegram-webhook", {
      method: "POST",
      headers: { "X-Telegram-Bot-Api-Secret-Token": env.WEBHOOK_SECRET, "Content-Type": "application/json" },
      body: JSON.stringify({
        callback_query: {
          id: "callback-test",
          from: { id: 999999999 },
          data: "status:BR-12345678:accepted",
          message: { chat: { id: env.ADMIN_CHAT_ID }, message_id: 7 }
        }
      })
    }), testEnv, ctx);
    assert.equal(response.status, 200);
    assert.equal(reads.includes("order:BR-12345678"), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Telegram webhook rejects a missing or incorrect secret token", async () => {
  const response = await worker.fetch(new Request("https://api.example.test/api/telegram-webhook", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Telegram-Bot-Api-Secret-Token": "wrong-secret" },
    body: JSON.stringify({ update_id: 1 })
  }), env, ctx);
  assert.equal(response.status, 403);
});



test("admin API rejects oversized JSON bodies before parsing or Telegram authorization", async () => {
  const oversized = JSON.stringify({ initData: "", padding: "x".repeat(9 * 1024 * 1024) });
  const response = await worker.fetch(new Request("https://api.example.test/api/admin/menu", {
    method: "POST",
    headers: { Origin: allowedOrigin, "Content-Type": "application/json" },
    body: oversized
  }), env, ctx);
  assert.equal(response.status, 413);
  assert.match((await response.json()).error, /слишком большой/i);
});

test("admin API rejects non-object JSON payloads cleanly", async () => {
  const response = await worker.fetch(new Request("https://api.example.test/api/admin/access", {
    method: "POST",
    headers: { Origin: allowedOrigin, "Content-Type": "application/json" },
    body: "null"
  }), env, ctx);
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /некорректный запрос/i);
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

test("delivery zone validation checks GeoJSON ring structure and coordinate bounds", () => {
  assert.ok(source.includes("function isValidDeliveryGeometry(geometry)"));
  assert.ok(source.includes("ring.length < 4"));
  assert.ok(source.includes("totalPositions > 5000"));
  assert.ok(source.includes("lon < -180 || lon > 180 || lat < -90 || lat > 90"));
  assert.ok(source.includes("!isValidDeliveryGeometry(geometry)"));
});

test("checkout rejects invalid stored delivery polygons instead of evaluating them", () => {
  const start = source.indexOf("const validZones = zones.filter(zone => isValidDeliveryGeometry(zone?.geometry || zone))");
  const end = source.indexOf("const point = [lon, lat]", start);
  assert.ok(start >= 0 && end > start);
  const checkout = source.slice(start, end);
  assert.match(checkout, /if \(!validZones\.length\) return json/);
  assert.doesNotMatch(checkout, /inside = zones\.some/);
});

test("Google Drive customer archive preserves phone, name and Telegram ID", () => {
  const start = source.indexOf("async function googleDriveArchiveOrders(env, extraOrders = [])");
  const end = source.indexOf("\nasync function ", start + 10);
  const archive = source.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.match(archive, /const identity = \[String\(source\.phone \|\| ""\), String\(source\.customer \|\| ""\), String\(source\.telegramId \|\| ""\)\]/);
  assert.match(archive, /const index = 13 \+ offset/);
  assert.match(archive, /String\(order\.phone \|\| ""\), String\(order\.customer \|\| ""\), String\(order\.telegramId \|\| ""\)/);
  assert.doesNotMatch(archive, /for \(const index of \[13, 14, 15\]\)/);
});

test("expired order PII cleanup removes precise delivery coordinates and address components", () => {
  const start = source.indexOf("async function cleanupExpiredOrderPii(env, now)");
  const end = source.indexOf("async function cleanupExpiredTestOrders", start);
  const cleanup = source.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.match(cleanup, /"deliveryPoint"/);
  assert.match(cleanup, /"deliveryDetails"/);
  assert.match(cleanup, /"address"/);
  assert.match(cleanup, /"phone"/);
});

test("expired order PII cleanup does not retain completed orders because another order is active", () => {
  const start = source.indexOf("async function cleanupExpiredOrderPii(env, now)");
  const end = source.indexOf("\nasync function cleanupExpiredTestOrders", start);
  const cleanup = source.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.match(cleanup, /WHERE pii_expires_at IS NOT NULL AND pii_expires_at <= \? LIMIT 100/);
  assert.doesNotMatch(cleanup, /NOT EXISTS \(SELECT 1 FROM orders active/);
});

test("scheduled worker runs expired order PII redaction after expiry migration", () => {
  const migration = source.indexOf("await migrateOrderPiiRetention(env)");
  const cleanup = source.indexOf("await cleanupExpiredOrderPii(env, now)", migration);
  const nextTask = source.indexOf("await cleanupUnusedArchiveCopies(env)", migration);
  assert.ok(migration >= 0);
  assert.ok(cleanup > migration);
  assert.ok(nextTask > cleanup);
});

test("stock reservation rejects tracked products missing from the current stock record", () => {
  const start = source.indexOf("async function adjustOrderStock(env, reservations, delta)");
  const end = source.indexOf("\nasync function updateOrderStatus", start);
  const helper = source.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.equal((helper.match(/if \(delta < 0 && applicable.length !== entries.length\) return null;/g) || []).length, 2);
});

test("stock reservation helper merges duplicate product IDs before atomic D1 updates", () => {
  assert.ok(source.includes("const quantitiesByProduct = new Map()"));
  assert.ok(source.includes("const combined = (quantitiesByProduct.get(productId) || 0) + qty"));
  assert.ok(source.includes("const entries = [...quantitiesByProduct].map(([productId, qty]) => ({ productId, qty }))"));
});

test("shared menu avoids quota-consuming KV list and probes legacy images by product ID", () => {
  const start = source.indexOf("async function getSharedMenu(env)");
  const end = source.indexOf("async function handleAdminApi", start);
  const helper = source.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.ok(!helper.includes("PHONE_BOOK.list("));
  assert.ok(helper.includes('PHONE_BOOK.get("menu-image:" + id)'));
  assert.ok(helper.includes("imageRowsById.get(id)"));
});

test("scheduled order scan includes courier status for delivery notifications", () => {
  assert.ok(source.includes("status IN ('pending', 'accepted', 'preparing', 'ready', 'courier', 'completed', 'cancelled')"));
  assert.ok(source.includes('telegram-order-status:'));
  assert.ok(source.includes('expectedMarker'));
  assert.ok(source.includes('if (await env.PHONE_BOOK.get(markerKey) === expectedMarker) return true'));
  assert.ok(source.includes('expirationTtl: 30 * 86400'));
});


test("small customer and phone endpoints reject oversized JSON before Telegram verification", async () => {
  const paths = [
    "/api/request-phone",
    "/api/phone-status",
    "/api/customer/delete-profile",
    "/api/customer/profile",
    "/api/customer/orders"
  ];
  for (const path of paths) {
    const response = await worker.fetch(new Request("https://api.example.test" + path, {
      method: "POST",
      headers: { Origin: allowedOrigin, "Content-Type": "application/json" },
      body: JSON.stringify({ initData: "", padding: "x".repeat(17 * 1024) })
    }), { ...env, HISTORY_DB: {} }, ctx);
    assert.equal(response.status, 413, path);
  }
});

test("Telegram webhook rejects oversized updates before parsing or handling callbacks", async () => {
  const response = await worker.fetch(new Request("https://api.example.test/api/telegram-webhook", {
    method: "POST",
    headers: {
      "X-Telegram-Bot-Api-Secret-Token": env.WEBHOOK_SECRET,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ update_id: 1, padding: "x".repeat(1024 * 1024 + 1) })
  }), env, ctx);
  assert.equal(response.status, 413);
});


test("delivery polygon excludes interior holes and includes the outer boundary", () => {
  const start = source.indexOf("function deliveryPointInRing(point, ring)");
  const end = source.indexOf("\nasync function hmac", start);
  assert.ok(start >= 0 && end > start);
  const helpers = new Function(source.slice(start, end) + "; return { deliveryPointInGeometry };")();
  const polygon = {
    type: "Polygon",
    coordinates: [
      [[0,0],[10,0],[10,10],[0,10],[0,0]],
      [[3,3],[7,3],[7,7],[3,7],[3,3]]
    ]
  };
  assert.equal(helpers.deliveryPointInGeometry([1, 1], polygon), true);
  assert.equal(helpers.deliveryPointInGeometry([5, 5], polygon), false);
  assert.equal(helpers.deliveryPointInGeometry([0, 5], polygon), true);
  assert.equal(helpers.deliveryPointInGeometry([3, 5], polygon), false);
});

test("delivery multipolygon accepts points only inside one of its component polygons", () => {
  const start = source.indexOf("function deliveryPointInRing(point, ring)");
  const end = source.indexOf("\nasync function hmac", start);
  assert.ok(start >= 0 && end > start);
  const helpers = new Function(source.slice(start, end) + "; return { deliveryPointInGeometry };")();
  const square = (left, right) => [[left,0],[right,0],[right,10],[left,10],[left,0]];
  const geometry = { type: "MultiPolygon", coordinates: [[square(0, 5)], [square(10, 15)]] };
  assert.equal(helpers.deliveryPointInGeometry([2, 5], geometry), true);
  assert.equal(helpers.deliveryPointInGeometry([12, 5], geometry), true);
  assert.equal(helpers.deliveryPointInGeometry([7, 5], geometry), false);
});


test("initial Telegram notification metadata cannot overwrite a fast admin status transition", () => {
  const helperStart = source.indexOf("async function saveOrderNotificationState(env, orderId, updates, clearFields = [])");
  const helperEnd = source.indexOf("\nasync function getOrder(env, orderId, reconcileFallback = false)", helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart);
  const helper = source.slice(helperStart, helperEnd);
  assert.match(helper, /const current = await getOrder\(env, orderId, true\)/);
  assert.match(helper, /saveOrder\(env, next, current\.status\)/);
  assert.match(helper, /attempt < 5/);
  assert.match(helper, /if \(!env\.HISTORY_DB\)/);

  const checkoutStart = source.indexOf("const pendingAdminIds = [...adminChatIds];");
  const ownerTargetStart = source.indexOf("const ownerTarget =", checkoutStart);
  const checkoutEnd = source.indexOf("if (!env.HISTORY_DB) {", ownerTargetStart);
  assert.ok(checkoutStart >= 0 && checkoutEnd > checkoutStart);
  const checkout = source.slice(checkoutStart, checkoutEnd);
  assert.equal((checkout.match(/saveOrderNotificationState\(env, orderId,/g) || []).length, 2);
  assert.equal((checkout.match(/await saveOrder\(env, orderRecord\)/g) || []).length, 0);
});


test("customer order-created notifications are durably retried until Telegram confirms delivery", () => {
  const helperStart = source.indexOf("async function notifyCustomerOrderCreated(env, order)");
  const helperEnd = source.indexOf("\nasync function updateTelegramOrderMessages", helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart);
  const helper = source.slice(helperStart, helperEnd);
  assert.ok(helper.includes("customerOrderNotificationSentAt"));
  assert.ok(helper.includes("customerOrderNotificationAttempts"));
  assert.ok(helper.includes("lastCustomerOrderNotificationError"));
  assert.ok(helper.includes("saveOrderNotificationState"));
  const messageHelper = source.slice(source.indexOf("function customerOrderCreatedMessage(order)"), helperStart);
  assert.ok(messageHelper.includes("statusLabels[order.status] || statusLabels.pending"));
  const scheduled = source.slice(source.indexOf("async scheduled(controller, env, ctx)"));
  assert.ok(scheduled.includes("await notifyCustomerOrderCreated(env, order)"));
  assert.ok(scheduled.includes("customerOrderCreatedDelivered"));
});

test("admin order notification delivery is checkpointed per recipient and retries only pending recipients", () => {
  assert.ok(source.includes("adminNotificationPendingChatIds: [...adminChatIds]"));
  assert.ok(source.includes("adminNotificationPendingChatIds: [...pendingAdminIds]"));
  assert.ok(source.includes("saveOrderNotificationState(env, orderId, updates"));
  const scheduled = source.slice(source.indexOf("async scheduled(controller, env, ctx)"));
  assert.ok(scheduled.includes("Array.isArray(order.adminNotificationPendingChatIds)"));
  assert.ok(scheduled.includes("saveOrderNotificationState(env, order.orderId, updates"));
});
test("scheduled processing prioritizes active orders and rotates through all D1 pages", () => {
  const pagerStart = source.indexOf("async function listScheduledD1OrderIds(env, limit = 1000)");
  const pagerEnd = source.indexOf("async function getOrder(", pagerStart);
  const scanStart = source.indexOf("let orderIds = [];", source.indexOf("async scheduled"));
  const scanEnd = source.indexOf("for (const orderIdFromIndex of orderIds)", scanStart);
  assert.ok(pagerStart >= 0 && pagerEnd > pagerStart);
  const pager = source.slice(pagerStart, pagerEnd);
  assert.ok(pager.includes("scheduler:order-d1-cursor"));
  assert.ok(pager.includes("queue_priority ASC, order_id ASC"));
  assert.ok(pager.includes("priority: -1, orderId:"));
  assert.ok(pager.includes("rows.length < limit"));
  assert.ok(scanStart >= 0 && scanEnd > scanStart);
  assert.ok(source.includes("orderIds = await listScheduledD1OrderIds(env)"));
  assert.ok(source.includes("status IN ('pending', 'accepted', 'preparing', 'ready', 'courier', 'completed', 'cancelled')"));
  assert.ok(source.includes("for (const orderIdFromIndex of orderIds) {"));
  assert.ok(!source.includes("for (const orderIdFromIndex of orderIds.slice(-1000)"));
});


test("scheduled fallback order queue paginates KV results across cron runs", () => {
  const helperStart = source.indexOf("async function listFallbackOrderIds(env, limit = 1000)");
  const helperEnd = source.indexOf("async function getOrder(", helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart);
  const helper = source.slice(helperStart, helperEnd);
  assert.ok(helper.includes('const cursorKey = "scheduler:order-fallback-cursor"'));
  assert.ok(helper.includes("PHONE_BOOK.list("));
  assert.ok(helper.includes("listed.list_complete || !listed.cursor"));
  assert.ok(helper.includes("PHONE_BOOK.put(cursorKey, listed.cursor"));
  const scheduledStart = source.indexOf("async scheduled");
  const scheduled = source.slice(scheduledStart);
  assert.ok(scheduled.includes("listFallbackOrderIds(env)"));
});
test("order persistence timestamps and reconciles a newer KV fallback after D1 recovery", () => {
  const saveStart = source.indexOf("async function saveOrder(env, order, expectedStatus = null)");
  const saveEnd = source.indexOf("\n\n// Merge initial Telegram", saveStart);
  const save = source.slice(saveStart, saveEnd);
  assert.match(save, /_storageUpdatedAt: new Date\(\)\.toISOString\(\)/);
  assert.match(save, /if \(changed\) await clearFallback\(\)/);
  assert.match(save, /await clearFallback\(\);\s*return true;/);
  const readStart = source.indexOf("async function getOrder(env, orderId, reconcileFallback = false)");
  const readEnd = source.indexOf("\nasync function cleanupLegacyCustomerPhoneRecords", readStart);
  const read = source.slice(readStart, readEnd);
  assert.match(read, /PHONE_BOOK\.get\("order-fallback:" \+ String\(orderId\), "json"\)/);
  assert.match(read, /fallbackTime > primaryTime/);
  assert.match(read, /await saveOrder\(env, fallback\)/);
  assert.ok(read.includes('env.PHONE_BOOK.delete("order-fallback:" + String(orderId))'));
});

test("D1 order reads avoid KV fallback probes unless reconciliation is requested", () => {
  const readStart = source.indexOf("async function getOrder(env, orderId, reconcileFallback = false)");
  const readEnd = source.indexOf("\nasync function cleanupLegacyCustomerPhoneRecords", readStart);
  const read = source.slice(readStart, readEnd);
  assert.match(read, /if \(reconcileFallback && env\.PHONE_BOOK\)/);
  assert.match(read, /PHONE_BOOK\.get\("order-fallback:" \+ String\(orderId\), "json"\)/);
  const scheduledStart = source.indexOf("async scheduled(controller, env, ctx)");
  const scheduled = source.slice(scheduledStart);
  assert.match(scheduled, /const fallbackOrderIds = new Set\(\)/);
  assert.match(scheduled, /fallbackOrderIds\.add\(id\)/);
  assert.match(scheduled, /getOrder\(env, currentOrderId, fallbackOrderIds\.has\(currentOrderId\)\)/);
});

test("tracked-stock checkout atomically reserves stock and persists the order in one D1 batch", () => {
  const helperStart = source.indexOf("async function saveOrderWithStockReservation(");
  const helperEnd = source.indexOf("\nasync function updateOrderStatus", helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart);
  const helper = source.slice(helperStart, helperEnd);
  assert.match(helper, /HISTORY_DB\.batch\(statements\)/);
  assert.match(helper, /UPDATE order_idempotency SET order_saved=2/);
  assert.match(helper, /UPDATE menu_metadata SET product_stocks_json=json_set/);
  assert.match(helper, /UPDATE order_idempotency SET order_saved=1/);
  assert.match(helper, /INSERT INTO orders/);
  assert.match(helper, /if \(changes\[0\] === 0\) return null/);
  const checkoutStart = source.indexOf("const stockToReserve = Object.entries(requestedQuantities)");
  const checkoutEnd = source.indexOf("const customerOrderMessage =", checkoutStart);
  const checkout = source.slice(checkoutStart, checkoutEnd);
  assert.match(checkout, /saveOrderWithStockReservation\(\s*env, orderRecord, stockReservations, user\.id, idempotencyKey, Object\.keys\(requestedQuantities\)\s*\)/);
  assert.doesNotMatch(checkout, /adjustOrderStock\(env, stockToReserve, -1\)/);
});


test("Telegram webhook rejects a contact without a matching sender user_id", async () => {
  const cases = [
    { phone_number: "+79990000000" },
    { user_id: 456, phone_number: "+79990000000" }
  ];
  for (const contact of cases) {
    const writes = [];
    const testEnv = {
      ...env,
      PHONE_BOOK: {
        async get() { return null; },
        async put(key) { writes.push(String(key)); },
        async delete() {}
      }
    };
    const originalFetch = globalThis.fetch;
    let telegramMessage = null;
    globalThis.fetch = async (_url, options) => {
      telegramMessage = JSON.parse(options.body || "{}");
      return new Response(JSON.stringify({ok:true,result:{message_id:1}}), {
        status:200,
        headers:{"Content-Type":"application/json"}
      });
    };
    try {
      const response = await worker.fetch(new Request("https://api.example.test/api/telegram-webhook", {
        method:"POST",
        headers:{
          "X-Telegram-Bot-Api-Secret-Token":env.WEBHOOK_SECRET,
          "Content-Type":"application/json"
        },
        body:JSON.stringify({
          message:{
            from:{id:123456789},
            chat:{id:123456789,type:"private"},
            contact
          }
        })
      }), testEnv, ctx);
      assert.equal(response.status, 200);
      assert.match(String(telegramMessage?.text || ""), /именно свой контакт/i);
      assert.equal(writes.some(key => key === "telegram:123456789" || key === "customer:profile:123456789"), false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  }
});


test("Google Drive source backups pin the current main commit and use unique names", async () => {
  const start = source.indexOf("async function googleDriveSourceBackup(env)");
  const end = source.indexOf("\nfunction googleCsvCell", start);
  assert.ok(start >= 0 && end > start, "source backup function should exist");
  const backupSource = source.slice(start, end);
  const backup = new Function(
    "googleDriveAccessToken",
    backupSource + "; return googleDriveSourceBackup;"
  )(async () => "test-access-token");

  const sourceCommitSha = "a".repeat(40);
  const calls = [];
  let uploadedName = "";
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const target = String(url);
    calls.push({url:target,method:options.method || "GET"});
    if (target.endsWith("/commits/main")) {
      return new Response(JSON.stringify({sha:sourceCommitSha}), {status:200});
    }
    if (target.endsWith("/zipball/" + sourceCommitSha)) {
      return new Response(new Uint8Array([0x50,0x4b,0x03,0x04]), {status:200});
    }
    if (target.includes("www.googleapis.com/upload/drive/v3/files")) {
      const bodyText = await options.body.text();
      uploadedName = /"name":"([^"]+)"/.exec(bodyText)?.[1] || "";
      return new Response(JSON.stringify({id:"drive-source-backup"}), {status:200});
    }
    if (target.includes("/drive/v3/files/drive-source-backup?fields=")) {
      return new Response(JSON.stringify({
        id:"drive-source-backup",
        name:uploadedName,
        mimeType:"application/zip",
        size:"4",
        webViewLink:"https://drive.example.test/file"
      }), {status:200});
    }
    if (target.includes("/drive/v3/files/drive-source-backup?alt=media")) {
      return new Response(new Uint8Array([0x50,0x4b,0x03,0x04]), {status:200});
    }
    throw new Error("Unexpected fetch in source backup test: " + target);
  };

  try {
    const result = await backup({});
    assert.equal(result.verified, true);
    assert.equal(result.readbackVerified, true);
    assert.match(result.sha256, /^[a-f0-9]{64}$/);
    assert.ok(calls.some(call => call.url.includes("/drive/v3/files/drive-source-backup?alt=media")));
    assert.equal(result.sourceBranch, "main");
    assert.equal(result.sourceCommitSha, sourceCommitSha);
    assert.match(result.name, /^BROASTED_source_.*\.zip$/);
    assert.ok(calls.some(call => call.url.endsWith("/commits/main")));
    assert.ok(calls.some(call => call.url.endsWith("/zipball/" + sourceCommitSha)));
    assert.equal(calls.some(call => call.url.includes("backup%2Fproduction-2026-12-14")), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("minute cron does not spend KV writes on an unused heartbeat marker", () => {
  assert.equal(source.includes('"google-drive:cron-last-run"'), false);
});

test("muted admin notification recipients are suppressed without crashing or retrying forever", () => {
  const schedulerStart = source.indexOf('async scheduled(controller, env, ctx)');
  assert.ok(schedulerStart >= 0);
  const scheduler = source.slice(schedulerStart);
  const mutedGuard = scheduler.indexOf('if (!sentMessage)');
  const messageIdRead = scheduler.indexOf('messageId: sentMessage.message_id');
  assert.ok(mutedGuard >= 0 && messageIdRead > mutedGuard,
    "a muted Telegram recipient returns null and must be handled before reading message_id");
  assert.match(scheduler, /pendingIds\.delete\(String\(chatId\)\)/);
  assert.match(scheduler, /adminNotificationSuppressedAt/);
  assert.match(scheduler, /!order\.adminNotificationSuppressedAt/);
});

test("staff permissions support full owners while admins manage sellers only", () => {
  const start = source.indexOf("async function handleAdminApi(request, env, pathname)");
  const end = source.indexOf("\nasync function handleTelegramWebhook", start);
  assert.ok(start >= 0 && end > start);
  const adminApi = source.slice(start, end);
  assert.ok(adminApi.includes('const sellerAllowedPaths = ["/api/admin/orders", "/api/admin/order", "/api/admin/status", "/api/admin/stoplist", "/api/admin/stock"]'));
  assert.ok(adminApi.includes('if (!access.allowed || (!access.owner && access.role !== "admin"))'));
  assert.match(adminApi, /requestedRole !== "seller"/);
  assert.match(adminApi, /!access\.owner && target\.role !== "seller"/);
  assert.match(adminApi, /role === "owner"/);
  assert.match(adminApi, /Главного владельца нельзя удалить/);
  assert.match(adminApi, /Главного владельца нельзя изменить/);
  assert.match(source, /const isOwner = Boolean\(row && row\.role === "owner"\)/);
  assert.match(source, /primaryOwner: !!access\.primaryOwner/);
  assert.match(adminApi, /owner: item\.role === "owner", primaryOwner: false/);
  assert.doesNotMatch(adminApi, /1141130113/);

  assert.match(appSource, /canManageTarget=!self&&!item\.primaryOwner&&\(isOwner\|\|\(isAdmin&&item\.role==="seller"\)\)/);
  assert.match(appSource, /item\.role==="owner"\?"Владелец"/);
  assert.match(appSource, /ownerRoleOption\.hidden=!result\.owner/);
  assert.doesNotMatch(appSource, /1141130113/);
});
test("new-order burst protection allows normal repeat purchases and caps only new keys per customer", () => {
  assert.match(source, /const MAX_NEW_ORDERS_PER_MINUTE = 20/);
  assert.match(source, /CREATE TABLE IF NOT EXISTS order_creation_limits/);
  assert.match(source, /order_creation_limits\.window_start=excluded\.window_start/);
  assert.match(source, /order_creation_limits\.order_count\+1/);
  assert.match(source, /order_creation_limits\.order_count<\?/);
  assert.match(source, /RETURNING order_count/);
  assert.match(source, /status: 429|}, 429, allowedOrigin/);
  const checkoutStart = source.indexOf('const claimNow = Date.now();');
  const checkoutEnd = source.indexOf('const releaseIdempotencyClaim = async () =>', checkoutStart);
  const checkout = source.slice(checkoutStart, checkoutEnd);
  const duplicateReturn = checkout.indexOf('if (existingOrder) return json({ ok: true, duplicate: true');
  const rateCheck = checkout.indexOf('const rateLimit = await env.HISTORY_DB.prepare');
  assert.ok(duplicateReturn >= 0 && rateCheck > duplicateReturn);
  assert.match(checkout, /Math\.floor\(claimNow \/ 60000\) \* 60000/);
  assert.match(checkout, /DELETE FROM order_idempotency WHERE telegram_id=\? AND idempotency_key=\? AND order_id=\?/);
});


test("cancelled tracked-stock orders recover inventory atomically and scheduler retries interrupted releases", () => {
  const helperStart = source.indexOf("async function releaseCancelledOrderStock(env, order)");
  const helperEnd = source.indexOf("\nasync function updateOrderStatus", helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart, "atomic cancellation stock helper should exist");
  const helper = source.slice(helperStart, helperEnd);
  assert.match(helper, /HISTORY_DB\.batch\(statements\)/);
  assert.match(helper, /UPDATE menu_metadata SET product_stocks_json=json_set/);
  assert.match(helper, /COALESCE\(json_extract\(order_json,'\$\.stockReleased'\),0\)=0/);
  assert.match(helper, /updated_at=\?/);
  assert.match(helper, /const token = new Date\(\)\.toISOString\(\)/);
  assert.doesNotMatch(helper, /crypto\.randomUUID/);
  assert.match(helper, /stockReleased: true/);

  const updateStart = source.indexOf("async function updateOrderStatus");
  const updateEnd = source.indexOf("\nasync function getAdminChatIds", updateStart);
  const update = source.slice(updateStart, updateEnd);
  assert.match(update, /releaseCancelledOrderStock\(env, order\)/);
  assert.match(update, /current === nextStatus/);
  assert.match(update, /stockReleaseRecovered/);

  const schedulerStart = source.indexOf("async scheduled(controller, env, ctx)");
  const scheduler = source.slice(schedulerStart);
  assert.match(scheduler, /order\.status === "cancelled" && !order\.stockReleased/);
  assert.match(scheduler, /order = await releaseCancelledOrderStock\(env, order\)/);
});

test("per-customer order rate-limit counters are periodically pruned", () => {
  assert.match(source, /CREATE TABLE IF NOT EXISTS order_creation_limits/);
  assert.match(source, /DELETE FROM order_creation_limits WHERE window_start < \?/);
  const cleanupStart = source.indexOf('if (await env.PHONE_BOOK.get("orders:rate-limit-cleanup-date")');
  const cleanupEnd = source.indexOf('} catch (error) {', cleanupStart);
  const cleanup = source.slice(cleanupStart, cleanupEnd);
  assert.ok(cleanup.indexOf("CREATE TABLE IF NOT EXISTS order_creation_limits") < cleanup.indexOf("DELETE FROM order_creation_limits"));
  assert.match(source, /orders:rate-limit-cleanup-date/);
  assert.match(source, /now - 24 \* 60 \* 60 \* 1000/);
});


test("cancelled-order stock release marks inventory and order together in a D1 batch", async () => {
  const helperStart = source.indexOf("async function releaseCancelledOrderStock(env, order)");
  const helperEnd = source.indexOf("\nasync function updateOrderStatus", helperStart);
  const helperSource = source.slice(helperStart, helperEnd);
  let batchCalls = 0;
  let statements = [];
  const db = {
    prepare(sql) {
      return {
        sql,
        bind(...bindings) { this.bindings = bindings; return this; },
        async first() {
          assert.match(sql, /SELECT product_stocks_json FROM menu_metadata/);
          return { product_stocks_json: JSON.stringify({ "12": 4 }) };
        }
      };
    },
    async batch(batchStatements) {
      batchCalls++;
      statements = batchStatements;
      return [{meta:{changes:1}},{meta:{changes:1}}];
    }
  };
  const release = new Function(
    "crypto",
    "getOrder",
    "saveOrder",
    "adjustOrderStock",
    helperSource + "; return releaseCancelledOrderStock;"
  )(globalThis.crypto, async () => null, async () => true, async () => []);
  const order = {
    orderId:"BR-CANCEL-ATOMIC",
    status:"cancelled",
    stockReleased:false,
    stockReservations:[{productId:"12",qty:2}],
    createdAt:"2026-12-14T10:00:00.000Z",
    total:100
  };
  const result = await release({HISTORY_DB:db}, order);
  assert.equal(result.stockReleased, true);
  assert.equal(batchCalls, 1);
  assert.equal(statements.length, 2);
  assert.match(statements[0].sql, /UPDATE menu_metadata SET product_stocks_json=json_set/);
  assert.match(statements[0].sql, /COALESCE\(json_extract\(order_json,'\$\.stockReleased'\),0\)=0/);
  assert.match(statements[1].sql, /UPDATE orders SET/);
  assert.match(statements[1].sql, /updated_at=\?/);
});

test("cancelled-order stock release treats a concurrent successful retry as already complete", async () => {
  const helperStart = source.indexOf("async function releaseCancelledOrderStock(env, order)");
  const helperEnd = source.indexOf("\nasync function updateOrderStatus", helperStart);
  const helperSource = source.slice(helperStart, helperEnd);
  let getCalls = 0;
  const db = {
    prepare(sql) {
      return {
        bind() { return this; },
        async first() { return {product_stocks_json:JSON.stringify({"12":4})}; }
      };
    },
    async batch() { return [{meta:{changes:0}},{meta:{changes:0}}]; }
  };
  const release = new Function(
    "crypto",
    "getOrder",
    "saveOrder",
    "adjustOrderStock",
    helperSource + "; return releaseCancelledOrderStock;"
  )(globalThis.crypto, async () => {
    getCalls++;
    return {orderId:"BR-CANCEL-ATOMIC",status:"cancelled",stockReleased:true};
  }, async () => true, async () => []);
  const result = await release({HISTORY_DB:db}, {
    orderId:"BR-CANCEL-ATOMIC",status:"cancelled",stockReleased:false,
    stockReservations:[{productId:"12",qty:2}]
  });
  assert.equal(result.stockReleased,true);
  assert.equal(getCalls,1);
});

// Regression coverage intentionally exercises valid numeric stock product IDs.


test("concurrent tracked-stock checkouts cannot oversell the same inventory", async () => {
  const helperStart = source.indexOf("async function saveOrderWithStockReservation(");
  const helperEnd = source.indexOf("\nasync function updateOrderStatus", helperStart);
  const helperSource = source.slice(helperStart, helperEnd);
  assert.ok(helperStart >= 0 && helperEnd > helperStart);
  let stock = 5;
  const idempotency = new Map();
  const orders = new Map();
  let batchTail = Promise.resolve();
  const db = {
    prepare(sql) {
      return {
        sql,
        bindings: [],
        bind(...bindings) { this.bindings = bindings; return this; }
      };
    },
    async batch(statements) {
      let release;
      const previous = batchTail;
      batchTail = new Promise(resolve => { release = resolve; });
      await previous;
      try {
        const [claim, reserve, markSaved, insertOrder] = statements;
        assert.match(claim.sql, /order_saved=2/);
        assert.match(claim.sql, /CAST\(json_extract\(product_stocks_json/);
        assert.match(reserve.sql, /product_stocks_json=json_set/);
        assert.match(reserve.sql, /order_saved=2/);
        assert.match(markSaved.sql, /order_saved=1/);
        assert.match(insertOrder.sql, /INSERT INTO orders/);
        const [, userId, key, orderId] = claim.bindings;
        const id = userId + ":" + key;
        if (idempotency.has(id) || stock < 4) return [{meta:{changes:0}},{meta:{changes:0}},{meta:{changes:0}},{meta:{changes:0}}];
        idempotency.set(id, {orderId, saved:2});
        stock -= 4;
        idempotency.get(id).saved = 1;
        orders.set(orderId, true);
        return [{meta:{changes:1}},{meta:{changes:1}},{meta:{changes:1}},{meta:{changes:1}}];
      } finally {
        release();
      }
    }
  };
  const reserveStock = new Function(helperSource + "; return saveOrderWithStockReservation;")();
  const makeOrder = id => ({
    orderId:id, createdAt:"2026-12-14T10:00:00.000Z",
    status:"pending", total:400, items:[{id:"12",qty:4,price:100}]
  });
  const results = await Promise.all([
    reserveStock({HISTORY_DB:db},makeOrder("BR-STRESS-A"),[{productId:"12",qty:4}],"111","key-a",["12"]),
    reserveStock({HISTORY_DB:db},makeOrder("BR-STRESS-B"),[{productId:"12",qty:4}],"222","key-b",["12"])
  ]);
  assert.equal(results.filter(Boolean).length,1);
  assert.equal(stock,1);
  assert.equal(orders.size,1);
  assert.equal([...idempotency.values()].filter(row=>row.saved===1).length,1);
});

test("concurrent cancellation retries return tracked inventory exactly once", async () => {
  const helperStart = source.indexOf("async function releaseCancelledOrderStock(env, order)");
  const helperEnd = source.indexOf("\nasync function updateOrderStatus", helperStart);
  const helperSource = source.slice(helperStart, helperEnd);
  assert.ok(helperStart >= 0 && helperEnd > helperStart);
  let stock = 3;
  const order = {
    orderId:"BR-STRESS-CANCEL", status:"cancelled", stockReleased:false,
    stockReservations:[{productId:"12",qty:2}], createdAt:"2026-12-14T10:00:00.000Z", total:200
  };
  let batchTail = Promise.resolve();
  const db = {
    prepare(sql) {
      return {
        sql, bindings:[],
        bind(...bindings) { this.bindings=bindings; return this; },
        async first() {
          assert.match(sql,/SELECT product_stocks_json FROM menu_metadata/);
          return {product_stocks_json:JSON.stringify({"12":stock})};
        }
      };
    },
    async batch(statements) {
      let release;
      const previous=batchTail;
      batchTail=new Promise(resolve=>{release=resolve;});
      await previous;
      try {
        assert.match(statements[0].sql,/COALESCE\(json_extract\(order_json,'\$\.stockReleased'\),0\)=0/);
        assert.match(statements[1].sql,/COALESCE\(json_extract\(order_json,'\$\.stockReleased'\),0\)=0/);
        if (order.stockReleased) return [{meta:{changes:0}},{meta:{changes:0}}];
        stock += 2;
        order.stockReleased=true;
        return [{meta:{changes:1}},{meta:{changes:1}}];
      } finally {
        release();
      }
    }
  };
  const releaseStock = new Function(
    "getOrder","saveOrder","adjustOrderStock",
    helperSource + "; return releaseCancelledOrderStock;"
  )(async()=>({...order}),async()=>true,async()=>[]);
  const initial={...order,stockReleased:false};
  const results=await Promise.all([
    releaseStock({HISTORY_DB:db},initial),
    releaseStock({HISTORY_DB:db},initial)
  ]);
  assert.equal(stock,5);
  assert.equal(order.stockReleased,true);
  assert.ok(results.every(result=>result.stockReleased===true));
});


test("admin stock edits cannot overwrite concurrent checkout reservations", () => {
  const stockStart = source.indexOf('if (pathname === "/api/admin/stock")');
  const stockEnd = source.indexOf('if (pathname === "/api/admin/stoplist")', stockStart);
  assert.ok(stockStart >= 0 && stockEnd > stockStart);
  const stockHandler = source.slice(stockStart, stockEnd);
  assert.match(stockHandler, /UPDATE menu_metadata SET product_stocks_json=json_set/);
  assert.match(stockHandler, /json_remove\(product_stocks_json, \?\)/);
  const d1StockPath = stockHandler.slice(0, stockHandler.indexOf("} else {"));
  assert.doesNotMatch(d1StockPath, /saveSharedMenu/);
  assert.match(stockHandler, /else \{[\s\S]*saveSharedMenu\(env, \{ \.\.\.menu, productStocks: stocks \}\)/);

  const menuSave = source.slice(source.indexOf('if (pathname === "/api/admin/menu")'), source.indexOf('if (pathname === "/api/admin/orders")'));
  assert.match(menuSave, /saveSharedMenu\(env, JSON\.parse\(value\), \{ preserveProductStocks: true \}\)/);
  const saveStart = source.indexOf("async function saveSharedMenu(env, menu, options = {})");
  const saveEnd = source.indexOf("\nasync function getSharedMenu", saveStart);
  const saveHelper = source.slice(saveStart, saveEnd);
  assert.match(saveHelper, /product_stocks_json=menu_metadata\.product_stocks_json/);
});


test("stop-list writes and checkout availability checks are serialized in D1", () => {
  const schemaStart = source.indexOf("async function ensureSharedMenuSchema(env)");
  const schemaEnd = source.indexOf("\nasync function saveSharedMenu", schemaStart);
  const schema = source.slice(schemaStart, schemaEnd);
  assert.match(schema, /ADD COLUMN stopped_products_json TEXT NOT NULL DEFAULT '\{\}'/);
  assert.match(schema, /stoplist-d1-v1/);
  assert.match(schema, /shared:stoplist/);
  assert.match(schema, /SELECT menu_id FROM menu_metadata WHERE menu_id='shared'/);
  assert.match(schema, /UPDATE menu_metadata SET stopped_products_json=\?[\s\S]*NOT EXISTS/);
  assert.match(schema, /INSERT OR IGNORE INTO menu_schema_migrations[\s\S]*SELECT \?, \? WHERE EXISTS/);
  assert.ok(schema.indexOf('UPDATE menu_metadata SET stopped_products_json') < schema.indexOf('INSERT OR IGNORE INTO menu_schema_migrations'));
  assert.doesNotMatch(schema, /PHONE_BOOK\.get\("shared:stoplist", "json"\)\.catch/);

  const stopStart = source.indexOf('if (pathname === "/api/admin/stoplist")');
  const stopEnd = source.indexOf('if (pathname === "/api/admin/optimize-menu-images")', stopStart);
  const stopHandler = source.slice(stopStart, stopEnd);
  assert.match(stopHandler, /UPDATE menu_metadata SET stopped_products_json=json_set/);
  assert.match(stopHandler, /UPDATE menu_metadata SET stopped_products_json=json_remove/);
  const exportStart = source.indexOf('if (pathname === "/api/admin/export")');
  const exportEnd = source.indexOf('if (pathname === "/api/admin/delivery-zones")', exportStart);
  const exportHandler = source.slice(exportStart, exportEnd);
  assert.match(exportHandler, /SELECT stopped_products_json FROM menu_metadata/);
  const d1StopBranches = [...stopHandler.matchAll(/if \(env\.HISTORY_DB\) \{([\s\S]*?)\} else \{/g)].map(match => match[1]).join("\n");
  assert.doesNotMatch(d1StopBranches, /PHONE_BOOK\.put\("shared:stoplist"/);

  const orderStart = source.indexOf("async function saveOrderWithStockReservation");
  const orderEnd = source.indexOf("\nasync function releaseCancelledOrderStock", orderStart);
  const saveOrder = source.slice(orderStart, orderEnd);
  assert.match(saveOrder, /stoplistCheck/);
  assert.match(saveOrder, /json_type\(stopped_products_json, \?\)/);
  assert.match(saveOrder, /UPDATE order_idempotency SET order_saved=2[\s\S]*stoplistCheck/);
  assert.match(saveOrder, /await env\.HISTORY_DB\.batch\(statements\)/);

  const publicMenuStart = source.indexOf('if (url.pathname === "/api/menu" && request.method === "GET")');
  const publicMenuEnd = source.indexOf('if ((url.pathname === "/api/admin/work-mode"', publicMenuStart);
  const publicMenu = source.slice(publicMenuStart, publicMenuEnd);
  assert.match(publicMenu, /menu stop-list read failed/);
  assert.match(publicMenu, /}, 503, allowedOrigin/);
  const stopReadStart = publicMenu.indexOf("let stoppedProducts = {};");
  const stopReadEnd = publicMenu.indexOf("const workModeRow", stopReadStart);
  const stopRead = publicMenu.slice(stopReadStart, stopReadEnd);
  assert.doesNotMatch(stopRead, /catch \{\s*\}/);

  const checkoutStart = source.indexOf('const idempotencyKey = String(body.idempotencyKey || "").trim();');
  const checkout = source.slice(checkoutStart, source.indexOf("await notifyCustomerOrderCreated", checkoutStart));
  assert.match(checkout, /SELECT stopped_products_json FROM menu_metadata/);
  assert.match(checkout, /stockReservations, user\.id, idempotencyKey, Object\.keys\(requestedQuantities\)/);
  assert.doesNotMatch(checkout, /if \(stockReservations\.length\)[\s\S]*saveOrder\(env, orderRecord\)/);
});


test("orders without tracked inventory still validate stop-list inside the D1 save batch", async () => {
  const helperStart = source.indexOf("async function saveOrderWithStockReservation(");
  const helperEnd = source.indexOf("\nasync function releaseCancelledOrderStock", helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart);
  const helperSource = source.slice(helperStart, helperEnd);
  let captured = [];
  const db = {
    prepare(sql) {
      return { sql, bindings: [], bind(...bindings) { this.bindings = bindings; return this; } };
    },
    async batch(statements) {
      captured = statements;
      return statements.map(() => ({ meta: { changes: 1 } }));
    }
  };
  const save = new Function(helperSource + "; return saveOrderWithStockReservation;")();
  const result = await save(
    { HISTORY_DB: db },
    { orderId: "BR-UNTRACKED-STOP", createdAt: "2026-12-14T10:00:00.000Z", status: "pending", total: 100 },
    [],
    "12345",
    "idempotency-key-123456",
    ["12"]
  );
  assert.deepEqual(result, []);
  assert.equal(captured.length, 3);
  assert.match(captured[0].sql, /stopped_products_json/);
  assert.match(captured[0].sql, /order_saved=2/);
  assert.doesNotMatch(captured.map(statement => statement.sql).join("\\n"), /UPDATE menu_metadata SET product_stocks_json/);
  assert.match(captured[2].sql, /INSERT INTO orders/);
});


test("Telegram privacy notice discloses the separate long-term Drive order archive", () => {
  assert.ok(source.includes("Этот архив ведётся отдельно"));
  assert.ok(source.includes("удаление профиля его не затрагивают"));
  assert.ok(source.includes("телефон, имя и Telegram ID"));
  assert.ok(source.includes("история заказов удалены из основной базы приложения"));
});


test("order retention never deletes D1 rows until Google Drive confirms the archive", async () => {
  const helperStart = source.indexOf("async function archiveAndDeleteOrders(env, rows)");
  const helperEnd = source.indexOf("\n\nasync function", helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart);
  const helperSource = source.slice(helperStart, helperEnd);
  let d1Deletes = 0;
  let kvDeletes = 0;
  const makeEnv = () => ({
    HISTORY_DB: {
      prepare(sql) {
        return {
          bind() {
            return { async run() {
              if (sql.startsWith("DELETE FROM orders")) {
                d1Deletes++;
                return { meta: { changes: 1, size_after: 12345 } };
              }
              return { meta: { changes: 1 } };
            }};
          }
        };
      }
    },
    PHONE_BOOK: {
      async delete() { kvDeletes++; },
      async get() { return null; },
      async put() {}
    }
  });
  const row = {
    order_id: "BR-ARCHIVE-1234",
    telegram_id: "123456789",
    order_json: JSON.stringify({
      orderId: "BR-ARCHIVE-1234", status: "completed",
      items: [{ id: "1", name: "Test", qty: 1, price: 100 }]
    })
  };
  const failedArchive = new Function("googleDriveArchiveOrders", helperSource + "; return archiveAndDeleteOrders;")(
    async () => { throw new Error("Drive unavailable"); }
  );
  let result = await failedArchive(makeEnv(), [row]);
  assert.equal(result.deleted, 0);
  assert.equal(result.archivePending, true);
  assert.equal(d1Deletes, 0);
  assert.equal(kvDeletes, 0);

  const unconfirmedArchive = new Function("googleDriveArchiveOrders", helperSource + "; return archiveAndDeleteOrders;")(
    async () => ({ confirmedOrderIds: [] })
  );
  result = await unconfirmedArchive(makeEnv(), [row]);
  assert.equal(result.deleted, 0);
  assert.equal(d1Deletes, 0);
  assert.equal(kvDeletes, 0);

  const confirmedArchive = new Function("googleDriveArchiveOrders", helperSource + "; return archiveAndDeleteOrders;")(
    async (_env, orders) => ({ confirmedOrderIds: orders.map(order => order.orderId) })
  );
  result = await confirmedArchive(makeEnv(), [row]);
  assert.equal(result.deleted, 1);
  assert.equal(result.archivePending, false);
  assert.equal(d1Deletes, 1);
  assert.equal(kvDeletes, 4);
});

test("order retention skips active and malformed orders", async () => {
  const helperStart = source.indexOf("async function archiveAndDeleteOrders(env, rows)");
  const helperEnd = source.indexOf("\n\nasync function", helperStart);
  const helperSource = source.slice(helperStart, helperEnd);
  let archiveCalls = 0;
  const retain = new Function("googleDriveArchiveOrders", helperSource + "; return archiveAndDeleteOrders;")(
    async () => { archiveCalls++; return { confirmedOrderIds: [] }; }
  );
  const env = {
    HISTORY_DB: { prepare() { throw new Error("D1 delete must not run"); } },
    PHONE_BOOK: { async delete() { throw new Error("KV delete must not run"); } }
  };
  const result = await retain(env, [{
    order_id: "BR-ACTIVE-1234",
    order_json: JSON.stringify({ orderId: "BR-ACTIVE-1234", status: "preparing", items: [{ id: "1" }] })
  }, {
    order_id: "BR-BAD-12345",
    order_json: "{broken"
  }]);
  assert.equal(result.deleted, 0);
  assert.equal(result.archivePending, true);
  assert.equal(archiveCalls, 0);
});


test("delivery address proof is signed, short-lived, and bound to the customer and exact address point", async () => {
  const { webcrypto } = await import("node:crypto");
  const helperStart = source.indexOf("async function createDeliveryProof(");
  const helperEnd = source.indexOf("\nfunction hasBotBearer", helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart);
  const helperSource = source.slice(helperStart, helperEnd);
  const testHmac = async (keyBytes, message) => {
    const key = await webcrypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    return new Uint8Array(await webcrypto.subtle.sign("HMAC", key, new TextEncoder().encode(message)));
  };
  const testHex = bytes => [...bytes].map(byte => byte.toString(16).padStart(2, "0")).join("");
  const testEqual = (left, right) => {
    const a = new TextEncoder().encode(String(left || ""));
    const b = new TextEncoder().encode(String(right || ""));
    if (a.length !== b.length) return false;
    let diff = 0; for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
    return diff === 0;
  };
  const helpers = new Function("crypto", "hmac", "hex", "constantTimeEqual", helperSource +
    "; return { createDeliveryProof, verifyDeliveryProof };")(webcrypto, testHmac, testHex, testEqual);
  const testEnv = { BOT_TOKEN: "test-secret-token" };
  const proof = await helpers.createDeliveryProof(testEnv, "123456789", "улица Крыленко", "1", 59.893, 30.4494);
  assert.equal(await helpers.verifyDeliveryProof(testEnv, proof, "123456789", "улица Крыленко", "1", 59.893, 30.4494), true);
  assert.equal(await helpers.verifyDeliveryProof(testEnv, proof, "987654321", "улица Крыленко", "1", 59.893, 30.4494), false);
  assert.equal(await helpers.verifyDeliveryProof(testEnv, proof, "123456789", "улица Крыленко", "2", 59.893, 30.4494), false);
  assert.equal(await helpers.verifyDeliveryProof(testEnv, proof, "123456789", "улица Крыленко", "1", 59.894, 30.4494), false);
  assert.equal(await helpers.verifyDeliveryProof(testEnv, proof.slice(0, -1) + (proof.endsWith("0") ? "1" : "0"), "123456789", "улица Крыленко", "1", 59.893, 30.4494), false);
});

test("delivery checkout requires the server-issued proof returned by both address verification routes", () => {
  assert.match(source, /createDeliveryProof\(env, user\.id, verified\.street, verified\.house/);
  assert.match(source, /createDeliveryProof\(env, user\.id, street, house, lat, lon\)/);
  assert.match(source, /verifyDeliveryProof\(env, input\.deliveryProof, user\.id, street, house, lat, lon\)/);
  assert.match(appSource, /deliveryProof:selectedDeliveryProof/);
  assert.match(appSource, /selectedDeliveryProof=String\(data\.proof\|\|""\)/);
});


test("order persistence falls back to KV when D1 is temporarily unavailable", async () => {
  const start = source.indexOf("async function saveOrder(env, order, expectedStatus = null)");
  const end = source.indexOf("\n\n// Merge initial Telegram", start);
  assert.ok(start >= 0 && end > start);
  const helper = new Function(source.slice(start, end) + "; return saveOrder;")();
  const writes = [];
  const order = { orderId: "BR-D1-OUTAGE", status: "pending", total: 250 };
  const saved = await helper({
    HISTORY_DB: { prepare() { throw new Error("D1 temporarily unavailable"); } },
    PHONE_BOOK: {
      async put(key, value, options) { writes.push({ key, value: JSON.parse(value), options }); },
      async delete() {}
    }
  }, order);
  assert.equal(saved, true);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].key, "order-fallback:BR-D1-OUTAGE");
  assert.equal(writes[0].value.orderId, "BR-D1-OUTAGE");
  assert.ok(Number.isFinite(Date.parse(writes[0].value._storageUpdatedAt)));
});

test("conditional order status updates never fall back to an unconditional KV write", async () => {
  const start = source.indexOf("async function saveOrder(env, order, expectedStatus = null)");
  const end = source.indexOf("\n\n// Merge initial Telegram", start);
  const helper = new Function(source.slice(start, end) + "; return saveOrder;")();
  let kvWrites = 0;
  await assert.rejects(
    helper({
      HISTORY_DB: { prepare() { throw new Error("D1 temporarily unavailable"); } },
      PHONE_BOOK: { async put() { kvWrites++; }, async delete() {} }
    }, { orderId: "BR-STATUS-OUTAGE", status: "accepted" }, "pending"),
    /Conditional status update requires D1 availability/
  );
  assert.equal(kvWrites, 0);
});

test("order persistence reports failure when both D1 and KV are unavailable", async () => {
  const start = source.indexOf("async function saveOrder(env, order, expectedStatus = null)");
  const end = source.indexOf("\n\n// Merge initial Telegram", start);
  const helper = new Function(source.slice(start, end) + "; return saveOrder;")();
  await assert.rejects(
    helper({
      HISTORY_DB: { prepare() { throw new Error("D1 unavailable"); } },
      PHONE_BOOK: { async put() { throw new Error("KV unavailable"); }, async delete() {} }
    }, { orderId: "BR-BOTH-STORES-DOWN", status: "pending" }),
    /Не удалось сохранить заказ ни в основном, ни в резервном хранилище/
  );
});


test("ambiguous D1 checkout failures retain the idempotency claim to prevent duplicate orders", () => {
  const checkoutStart = source.indexOf('const stockToReserve = Object.entries(requestedQuantities)');
  const checkoutEnd = source.indexOf("await notifyCustomerOrderCreated(env, orderRecord)", checkoutStart);
  assert.ok(checkoutStart >= 0 && checkoutEnd > checkoutStart);
  const checkout = source.slice(checkoutStart, checkoutEnd);
  const persistenceCatch = checkout.slice(checkout.indexOf("} catch (error) {"));
  assert.match(persistenceCatch, /retaining idempotency claim/i);
  assert.match(persistenceCatch, /processing: true/);
  assert.match(persistenceCatch, /}, 503, allowedOrigin/);
  assert.doesNotMatch(persistenceCatch, /releaseIdempotencyClaim\(\)/);
  assert.match(checkout, /localStorage|idempotencyKey/);
});


test("customer status notifications suppress stale events instead of replaying them", async () => {
  const start = source.indexOf("async function notifyCustomerStatus(env, order)");
  const end = source.indexOf("\n\n\n\nfunction customerOrderCreatedMessage", start);
  assert.ok(start >= 0 && end > start);
  const helperSource = source.slice(start, end);
  let sends = 0;
  let saves = 0;
  const notify = new Function(
    "telegramCall",
    "saveOrder",
    helperSource + "; return notifyCustomerStatus;"
  )(
    async () => { sends++; },
    async () => { saves++; return true; }
  );
  const staleOrder = {
    orderId: "BR-STALE-STATUS",
    telegramId: "123456789",
    statusHistory: [
      { status: "cancelled", at: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString() },
      { status: "accepted" }
    ]
  };
  const result = await notify({}, staleOrder);
  assert.equal(sends, 0);
  assert.equal(result, true);
  assert.equal(saves, 1);
  assert.equal(staleOrder.statusHistory[0].notificationSuppressionReason, "event_too_old");
  assert.equal(staleOrder.statusHistory[1].notificationSuppressionReason, "missing_or_invalid_event_time");
  assert.ok(staleOrder.statusHistory.every(event => Boolean(event.notificationSuppressedAt)));
});

test("customer status notifications still send fresh events and persist delivery", async () => {
  const start = source.indexOf("async function notifyCustomerStatus(env, order)");
  const end = source.indexOf("\n\n\n\nfunction customerOrderCreatedMessage", start);
  const helperSource = source.slice(start, end);
  let sends = 0;
  let saves = 0;
  const notify = new Function(
    "telegramCall",
    "saveOrder",
    helperSource + "; return notifyCustomerStatus;"
  )(
    async (_env, method, payload) => {
      assert.equal(method, "sendMessage");
      assert.match(payload.text, /Заказ: BR-FRESH-STATUS/);
      sends++;
    },
    async () => { saves++; return true; }
  );
  const order = {
    orderId: "BR-FRESH-STATUS",
    telegramId: "123456789",
    statusHistory: [
      { status: "cancelled", at: new Date(Date.now() - 2 * 60 * 1000).toISOString() }
    ]
  };
  const result = await notify({}, order);
  assert.equal(sends, 1);
  assert.equal(result, true);
  assert.equal(saves, 1);
  assert.ok(Date.parse(order.statusHistory[0].notifiedAt));
  assert.equal(order.statusHistory[0].notificationSuppressedAt, undefined);
});
