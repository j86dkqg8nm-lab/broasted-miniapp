import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../worker/index.js", import.meta.url), "utf8");

function extractBetween(startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(start >= 0 && end > start, `Could not extract ${startMarker}`);
  return source.slice(start, end);
}

const listSource = extractBetween(
  "async function listFallbackOrderIds(env, limit = 1000)",
  "\nasync function getOrder("
);
const saveSource = extractBetween(
  "async function saveOrder(env, order, expectedStatus = null)",
  "\n\n// Merge initial Telegram"
);
const getSource = extractBetween(
  "async function getOrder(env, orderId, reconcileFallback = false)",
  "\nasync function cleanupLegacyCustomerPhoneRecords"
);
const archiveDeleteSource = extractBetween(
  "async function archiveAndDeleteOrders(env, rows)",
  "\nasync function migrateCustomerPhoneRetention"
);
const listFallbackOrderIds = new Function(listSource + "; return listFallbackOrderIds;")();
const { saveOrder, getOrder } = new Function(
  saveSource + "\n" + getSource + "; return { saveOrder, getOrder };"
)();
const archiveAndDeleteOrders = new Function(
  "googleDriveArchiveOrders",
  archiveDeleteSource + "; return archiveAndDeleteOrders;"
)(async (_env, orders) => ({
  confirmedOrderIds: orders.map(order => String(order.orderId))
}));

function makeKv(initial = new Map(), options = {}) {
  const values = new Map(initial);
  const calls = { list: 0, deletes: [], puts: [] };
  return {
    values,
    calls,
    async get(key, type) {
      const value = values.get(key);
      if (value === undefined) return null;
      if (type === "json") return typeof value === "string" ? JSON.parse(value) : value;
      return value;
    },
    async put(key, value, metadata) {
      calls.puts.push({ key, metadata });
      if (options.failPuts) throw new Error("simulated KV write outage");
      values.set(key, typeof value === "string" ? value : JSON.stringify(value));
    },
    async delete(key) {
      calls.deletes.push(key);
      values.delete(key);
    },
    async list({ prefix, limit, cursor }) {
      calls.list++;
      if (options.failList) throw new Error("simulated KV list outage");
      const names = [...values.keys()].filter(key => key.startsWith(prefix)).sort();
      const offset = cursor ? Number(cursor) : 0;
      const keys = names.slice(offset, offset + limit).map(name => ({ name }));
      const next = offset + keys.length;
      const complete = next >= names.length;
      return {
        keys,
        list_complete: complete,
        ...(complete ? {} : { cursor: String(next) })
      };
    }
  };
}

function makeD1(initialRows = new Map(), options = {}) {
  const rows = new Map(initialRows);
  const calls = { reads: 0, writes: 0 };
  return {
    rows,
    calls,
    prepare(sql) {
      let bindings = [];
      return {
        bind(...args) { bindings = args; return this; },
        async first() {
          calls.reads++;
          if (options.failReads) throw new Error("simulated D1 read outage");
          if (sql.includes("SELECT order_json FROM orders WHERE order_id = ?")) {
            const row = rows.get(String(bindings[0]));
            return row ? { order_json: row } : null;
          }
          throw new Error("Unexpected mocked D1 first(): " + sql);
        },
        async run() {
          calls.writes++;
          if (options.failWrites) throw new Error("simulated D1 write outage");
          if (sql.startsWith("INSERT INTO orders")) {
            rows.set(String(bindings[0]), String(bindings[5]));
            return { meta: { changes: 1 } };
          }
          throw new Error("Unexpected mocked D1 run(): " + sql);
        }
      };
    }
  };
}

function order(orderId, storageUpdatedAt, extra = {}) {
  return {
    orderId,
    status: "pending",
    createdAt: "2026-12-14T10:00:00.000Z",
    _storageUpdatedAt: storageUpdatedAt,
    ...extra
  };
}

test("fallback queue paginates 1,505 keys across cron-sized pages without skipping or duplicating", async () => {
  const initial = new Map();
  for (let i = 0; i < 1505; i++) {
    initial.set("order-fallback:BR-" + String(i).padStart(5, "0"), "{}");
  }
  const kv = makeKv(initial);
  const env = { PHONE_BOOK: kv };

  const first = await listFallbackOrderIds(env);
  const second = await listFallbackOrderIds(env);

  assert.equal(first.length, 1000);
  assert.equal(second.length, 505);
  assert.equal(new Set([...first, ...second]).size, 1505);
  assert.equal(kv.calls.list, 2);
  assert.equal(kv.values.has("scheduler:order-fallback-cursor"), false);
});

test("KV list failure leaves the saved pagination cursor untouched for retry", async () => {
  const kv = makeKv(new Map([["scheduler:order-fallback-cursor", "500"]]), { failList: true });
  await assert.rejects(() => listFallbackOrderIds({ PHONE_BOOK: kv }), /simulated KV list outage/);
  assert.equal(await kv.get("scheduler:order-fallback-cursor"), "500");
  assert.deepEqual(kv.calls.deletes, []);
});

test("D1 outage reads the fallback order without deleting the only durable copy", async () => {
  const saved = order("BR-OUTAGE", "2026-12-14T10:05:00.000Z");
  const kv = makeKv(new Map([["order-fallback:BR-OUTAGE", JSON.stringify(saved)]]));
  const db = makeD1(new Map(), { failReads: true });
  const result = await getOrder({ HISTORY_DB: db, PHONE_BOOK: kv }, saved.orderId, true);

  assert.deepEqual(result, saved);
  assert.equal(await kv.get("order-fallback:BR-OUTAGE", "json") !== null, true);
  assert.deepEqual(kv.calls.deletes, []);
  assert.equal(db.calls.writes, 0);
});

test("D1 recovery replays a fallback order and removes its KV copy only after persistence", async () => {
  const saved = order("BR-RECOVER", "2026-12-14T10:05:00.000Z");
  const kv = makeKv(new Map([["order-fallback:BR-RECOVER", JSON.stringify(saved)]]));
  const db = makeD1();
  const result = await getOrder({ HISTORY_DB: db, PHONE_BOOK: kv }, saved.orderId, true);

  assert.equal(result.orderId, saved.orderId);
  assert.equal(JSON.parse(db.rows.get(saved.orderId)).orderId, saved.orderId);
  assert.equal(await kv.get("order-fallback:BR-RECOVER"), null);
  assert.equal(db.calls.writes, 1);
});

test("a newer KV fallback wins over an older D1 snapshot during reconciliation", async () => {
  const older = order("BR-NEWER-KV", "2026-12-14T10:00:00.000Z", { note: "old" });
  const newer = order("BR-NEWER-KV", "2026-12-14T10:10:00.000Z", { note: "new" });
  const kv = makeKv(new Map([["order-fallback:BR-NEWER-KV", JSON.stringify(newer)]]));
  const db = makeD1(new Map([[older.orderId, JSON.stringify(older)]]));
  const result = await getOrder({ HISTORY_DB: db, PHONE_BOOK: kv }, older.orderId, true);

  assert.equal(result.note, "new");
  assert.equal(JSON.parse(db.rows.get(older.orderId)).note, "new");
  assert.equal(await kv.get("order-fallback:BR-NEWER-KV"), null);
});

test("an older KV fallback is discarded when D1 already contains the newer snapshot", async () => {
  const newer = order("BR-NEWER-D1", "2026-12-14T10:10:00.000Z", { note: "primary" });
  const older = order("BR-NEWER-D1", "2026-12-14T10:00:00.000Z", { note: "stale" });
  const kv = makeKv(new Map([["order-fallback:BR-NEWER-D1", JSON.stringify(older)]]));
  const db = makeD1(new Map([[newer.orderId, JSON.stringify(newer)]]));
  const result = await getOrder({ HISTORY_DB: db, PHONE_BOOK: kv }, newer.orderId, true);

  assert.equal(result.note, "primary");
  assert.equal(await kv.get("order-fallback:BR-NEWER-D1"), null);
  assert.equal(db.calls.writes, 0);
});

test("failed D1 replay and failed KV fallback write never trigger fallback deletion", async () => {
  const saved = order("BR-KEEP-FALLBACK", "2026-12-14T10:05:00.000Z");
  const kv = makeKv(new Map([["order-fallback:BR-KEEP-FALLBACK", JSON.stringify(saved)]]), { failPuts: true });
  const db = makeD1(new Map(), { failWrites: true });

  await assert.rejects(
    () => getOrder({ HISTORY_DB: db, PHONE_BOOK: kv }, saved.orderId, true),
    /Не удалось сохранить заказ/
  );
  assert.notEqual(await kv.get("order-fallback:BR-KEEP-FALLBACK"), null);
  assert.deepEqual(kv.calls.deletes, []);
});

test("scheduler consumes the extracted fallback pager and keeps the existing D1/KV read gate", () => {
  const schedulerStart = source.indexOf("async scheduled(controller, env, ctx)");
  const scheduler = source.slice(schedulerStart);
  assert.ok(scheduler.includes("const fallbackIds = await listFallbackOrderIds(env)"));
  assert.ok(scheduler.includes("fallbackOrderIds.add(id)"));
  assert.ok(scheduler.includes("getOrder(env, currentOrderId, fallbackOrderIds.has(currentOrderId))"));
  assert.ok(scheduler.includes("await runScheduledOrderSafely(currentOrderId, async () => {"));
});


const notifySource = extractBetween(
  "async function notifyCustomerStatus(env, order)",
  "\n\n\nasync function updateTelegramOrderMessages"
);
const updateMessagesSource = extractBetween(
  "async function updateTelegramOrderMessages(env, order)",
  "\nasync function cleanupLegacyOrderStatusMarkers"
);

test("customer status notification remains retryable after Telegram send failure", async () => {
  let shouldFail = true;
  let sends = 0;
  const notifyCustomerStatus = new Function(
    "telegramCall",
    "saveOrder",
    notifySource + "; return notifyCustomerStatus;"
  )(
    async () => {
      sends++;
      if (shouldFail) throw new Error("simulated Telegram outage");
      return { message_id: 42 };
    },
    async () => {}
  );
  const order = {
    orderId: "BR-NOTIFY-RETRY",
    telegramId: "12345",
    statusHistory: [{ status: "accepted", at: new Date().toISOString() }]
  };

  assert.equal(await notifyCustomerStatus({}, order), false);
  assert.equal(sends, 1);
  assert.equal(order.statusHistory[0].notifiedAt, undefined);
  assert.match(order.statusHistory[0].notificationError, /simulated Telegram outage/);

  shouldFail = false;
  assert.equal(await notifyCustomerStatus({}, order), true);
  assert.equal(sends, 2);
  assert.ok(order.statusHistory[0].notifiedAt);
  assert.equal(order.statusHistory[0].notificationError, undefined);
});

test("admin Telegram message update retries after failure and caches only confirmed delivery", async () => {
  let shouldFail = true;
  let edits = 0;
  const values = new Map();
  const updateTelegramOrderMessages = new Function(
    "filterMutedAdminIds",
    "telegramCall",
    "orderKeyboard",
    updateMessagesSource + "; return updateTelegramOrderMessages;"
  )(
    async (_env, ids) => ids,
    async () => {
      edits++;
      if (shouldFail) throw new Error("simulated Telegram edit outage");
      return true;
    },
    () => ({})
  );
  const env = {
    PHONE_BOOK: {
      async get(key) { return values.get(key) ?? null; },
      async put(key, value) { values.set(key, value); }
    }
  };
  const order = {
    orderId: "BR-ADMIN-RETRY",
    status: "preparing",
    message: "Тестовый заказ",
    orderUrl: "https://t.me/example",
    messageTargets: [{ chatId: "654", messageId: 7 }]
  };

  assert.equal(await updateTelegramOrderMessages(env, order), false);
  assert.equal(edits, 1);
  assert.equal(values.has("telegram-order-status:BR-ADMIN-RETRY"), false);

  shouldFail = false;
  assert.equal(await updateTelegramOrderMessages(env, order), true);
  assert.equal(edits, 2);
  assert.equal(values.has("telegram-order-status:BR-ADMIN-RETRY"), true);

  assert.equal(await updateTelegramOrderMessages(env, order), true);
  assert.equal(edits, 2, "confirmed message update should be served from the marker");
});


test("customer notification does not misclassify a persistence failure as Telegram failure", async () => {
  let sends = 0;
  let saves = 0;
  const notifyCustomerStatus = new Function(
    "telegramCall",
    "saveOrder",
    notifySource + "; return notifyCustomerStatus;"
  )(
    async () => { sends++; return { message_id: 43 }; },
    async () => { saves++; throw new Error("simulated D1 write failure"); }
  );
  const order = {
    orderId: "BR-NOTIFY-D1-FAIL",
    telegramId: "12345",
    statusHistory: [{ status: "accepted", at: new Date().toISOString() }]
  };

  await assert.rejects(
    () => notifyCustomerStatus({}, order),
    /simulated D1 write failure/
  );
  assert.equal(sends, 1, "Telegram send should occur only once in this invocation");
  assert.equal(saves, 1);
  assert.ok(order.statusHistory[0].notifiedAt, "successful Telegram response is recorded in memory");
  assert.equal(order.statusHistory[0].notificationError, undefined,
    "storage failure must not be reported as a Telegram send failure");
});

const safeOrderSource = extractBetween(
  "async function runScheduledOrderSafely(orderId, processOrder)",
  "\nexport default"
);

test("one scheduled order failure does not stop processing later orders", async () => {
  const runScheduledOrderSafely = new Function(
    safeOrderSource + "; return runScheduledOrderSafely;"
  )();
  const processed = [];
  const originalError = console.error;
  console.error = () => {};
  try {
    await runScheduledOrderSafely("BR-FAIL", async () => {
      processed.push("BR-FAIL");
      throw new Error("simulated D1 outage");
    });
    const result = await runScheduledOrderSafely("BR-NEXT", async () => {
      processed.push("BR-NEXT");
    });
    assert.equal(result, true);
    assert.deepEqual(processed, ["BR-FAIL", "BR-NEXT"]);
  } finally {
    console.error = originalError;
  }
});

const archiveCleanupSource = extractBetween(
  "async function cleanupUnusedArchiveCopies(env)",
  "\nasync function monitorOrderHistory"
);

test("archive cleanup KV flag read failure is contained and does not escape the scheduler task", async () => {
  const cleanupUnusedArchiveCopies = new Function(
    "TEMPORARY_DATA_RETENTION_SECONDS",
    archiveCleanupSource + "; return cleanupUnusedArchiveCopies;"
  )(86400);
  let listCalls = 0;
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(" "));
  try {
    await cleanupUnusedArchiveCopies({
      PHONE_BOOK: {
        async get(key) {
          if (key === "orders:archive-cleanup:done") {
            throw new Error("simulated KV read outage");
          }
          return null;
        },
        async list() {
          listCalls++;
          return { keys: [], list_complete: true };
        },
        async put() {},
        async delete() {}
      }
    });
  } finally {
    console.warn = originalWarn;
  }

  assert.equal(listCalls, 0, "cleanup should stop after its initial KV read fails");
  assert.match(warnings.join(" "), /legacy archive cleanup deferred/);
  assert.match(warnings.join(" "), /simulated KV read outage/);
});

const sourceBackupRequestSource = extractBetween(
  "async function processSourceBackupRequest(env)",
  "\nexport default"
);

test("source backup flag KV read failure does not abort scheduled processing", async () => {
  let backupCalls = 0;
  const errors = [];
  const originalError = console.error;
  console.error = (...args) => errors.push(args.join(" "));
  const processSourceBackupRequest = new Function(
    "googleDriveSourceBackup",
    sourceBackupRequestSource + "; return processSourceBackupRequest;"
  )(async () => { backupCalls++; });
  try {
    await processSourceBackupRequest({
      PHONE_BOOK: {
        async get() { throw new Error("simulated source flag KV outage"); }
      }
    });
  } finally {
    console.error = originalError;
  }

  assert.equal(backupCalls, 0, "backup should not run when its request flag cannot be read");
  assert.match(errors.join(" "), /source backup request check deferred/);
  assert.match(errors.join(" "), /scheduled order processing will continue/);
  assert.match(errors.join(" "), /simulated source flag KV outage/);
});

const scheduledD1PagerSource = extractBetween(
  "async function listScheduledD1OrderIds(env, limit = 1000)",
  "\nasync function getOrder("
);

test("D1 scheduler pager rotates through more than 1,000 orders without skipping IDs", async () => {
  const listScheduledD1OrderIds = new Function(
    scheduledD1PagerSource + "; return listScheduledD1OrderIds;"
  )();
  const rows = Array.from({ length: 1505 }, (_, i) => ({
    order_id: "BR-" + String(i + 1).padStart(4, "0"),
    queue_priority: 0
  }));
  const kv = makeKv();
  const db = {
    prepare() {
      let afterPriority, afterOrderId, limit;
      return {
        bind(priority, _samePriority, orderId, pageLimit) {
          afterPriority = priority;
          afterOrderId = orderId;
          limit = pageLimit;
          return this;
        },
        async all() {
          const filtered = rows.filter(row =>
            row.queue_priority > afterPriority ||
            (row.queue_priority === afterPriority && row.order_id > afterOrderId)
          );
          return { results: filtered.slice(0, limit) };
        }
      };
    }
  };
  const env = { PHONE_BOOK: kv, HISTORY_DB: db };
  const first = await listScheduledD1OrderIds(env);
  const second = await listScheduledD1OrderIds(env);
  assert.equal(first.length, 1000);
  assert.equal(second.length, 505);
  assert.equal(new Set([...first, ...second]).size, 1505);
  assert.equal(first[0], "BR-0001");
  assert.equal(second[504], "BR-1505");
  assert.equal(kv.values.has("scheduler:order-d1-cursor"), false, "cursor resets after the final partial page");
  const third = await listScheduledD1OrderIds(env);
  assert.equal(third[0], "BR-0001", "next cycle starts from the head");
});

test("D1 scheduler pager wraps to the head when the saved cursor reaches the end exactly", async () => {
  const listScheduledD1OrderIds = new Function(
    scheduledD1PagerSource + "; return listScheduledD1OrderIds;"
  )();
  const rows = Array.from({ length: 2 }, (_, i) => ({
    order_id: "BR-" + (i + 1),
    queue_priority: 0
  }));
  const kv = makeKv(new Map([["scheduler:order-d1-cursor", JSON.stringify({priority:0,orderId:"BR-2"})]]));
  const db = {
    prepare() {
      let afterPriority, afterOrderId, limit;
      return {
        bind(priority, _samePriority, orderId, pageLimit) {
          afterPriority = priority;
          afterOrderId = orderId;
          limit = pageLimit;
          return this;
        },
        async all() {
          return { results: rows.filter(row =>
            row.queue_priority > afterPriority ||
            (row.queue_priority === afterPriority && row.order_id > afterOrderId)
          ).slice(0, limit) };
        }
      };
    }
  };
  const ids = await listScheduledD1OrderIds({PHONE_BOOK:kv,HISTORY_DB:db},1);
  assert.deepEqual(ids, ["BR-1"]);
});

test("D1 scheduler cursor KV outage does not prevent returning a D1 page", async () => {
  const listScheduledD1OrderIds = new Function(
    scheduledD1PagerSource + "; return listScheduledD1OrderIds;"
  )();
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(" "));
  try {
    const ids = await listScheduledD1OrderIds({
      PHONE_BOOK: {
        async get() { throw new Error("simulated cursor KV outage"); },
        async put() { throw new Error("simulated cursor KV outage"); },
        async delete() { throw new Error("simulated cursor KV outage"); }
      },
      HISTORY_DB: {
        prepare() {
          return {
            bind() { return this; },
            async all() { return {results:[{order_id:"BR-1",queue_priority:0}]}; }
          };
        }
      }
    });
    assert.deepEqual(ids, ["BR-1"]);
  } finally {
    console.warn = originalWarn;
  }
  assert.match(warnings.join(" "), /scheduler cursor read failed/);
  assert.match(warnings.join(" "), /scheduler cursor update deferred/);
});


test("a redacted D1 order cannot be overwritten by a newer KV fallback", async () => {
  const redacted = order("BR-REDACTED", "2026-12-14T10:00:00.000Z", {
    piiRedactedAt: "2026-12-14T12:00:00.000Z"
  });
  const stalePiiFallback = order("BR-REDACTED", "2026-12-14T13:00:00.000Z", {
    phone: "+79990000000",
    address: "Private address"
  });
  const kv = makeKv(new Map([["order-fallback:BR-REDACTED", JSON.stringify(stalePiiFallback)]]));
  const db = makeD1(new Map([["BR-REDACTED", JSON.stringify(redacted)]]));
  const result = await getOrder({ HISTORY_DB: db, PHONE_BOOK: kv }, "BR-REDACTED", true);

  assert.deepEqual(result, redacted);
  assert.equal(await kv.get("order-fallback:BR-REDACTED"), null);
  assert.equal(db.calls.writes, 0);
});

test("retention removes all KV copies before deleting the canonical D1 order", async () => {
  const orderId = "BR-RETENTION";
  const events = [];
  const initial = new Map([
    ["order:" + orderId, JSON.stringify({orderId})],
    ["order-fallback:" + orderId, JSON.stringify({orderId})],
    ["accepted:" + orderId, "1"],
    ["orders:archive:" + orderId, JSON.stringify({orderId})],
    ["orders:index", JSON.stringify([orderId])],
    ["customer:orders:123", JSON.stringify([orderId])]
  ]);
  const kv = makeKv(initial);
  const originalDelete = kv.delete.bind(kv);
  kv.delete = async key => { events.push("kv:" + key); await originalDelete(key); };
  const db = {
    prepare(sql) {
      assert.match(sql, /^DELETE FROM orders WHERE order_id IN/);
      return {
        bind(...ids) { assert.deepEqual(ids, [orderId]); return this; },
        async run() { events.push("d1:delete"); return {meta:{changes:1,size_after:123}}; }
      };
    }
  };

  const result = await archiveAndDeleteOrders({HISTORY_DB:db,PHONE_BOOK:kv}, [
    {order_id:orderId,telegram_id:"123",order_json:JSON.stringify({orderId,status:"completed",items:[{id:"1",name:"Test",qty:1,price:100}]})}
  ]);

  assert.equal(result.deleted, 1);
  assert.ok(events.indexOf("kv:order-fallback:" + orderId) < events.indexOf("d1:delete"));
  assert.ok(events.indexOf("kv:orders:archive:" + orderId) < events.indexOf("d1:delete"));
  for (const key of ["order:" + orderId, "order-fallback:" + orderId, "accepted:" + orderId, "orders:archive:" + orderId]) {
    assert.equal(await kv.get(key), null, key + " should be deleted");
  }
  assert.deepEqual(await kv.get("orders:index", "json"), []);
  assert.deepEqual(await kv.get("customer:orders:123", "json"), []);
});

test("KV retention cleanup failure leaves the canonical D1 order intact for retry", async () => {
  const orderId = "BR-RETENTION-RETRY";
  const kv = makeKv(new Map([["order-fallback:" + orderId, JSON.stringify({orderId})]]));
  const originalDelete = kv.delete.bind(kv);
  kv.delete = async key => {
    if (key === "order-fallback:" + orderId) throw new Error("simulated KV delete outage");
    await originalDelete(key);
  };
  let d1Deleted = false;
  const db = {
    prepare() {
      return {
        bind() { return this; },
        async run() { d1Deleted = true; return {meta:{changes:1,size_after:0}}; }
      };
    }
  };

  await assert.rejects(
    () => archiveAndDeleteOrders({HISTORY_DB:db,PHONE_BOOK:kv}, [
      {order_id:orderId,telegram_id:"123",order_json:JSON.stringify({orderId,status:"completed",items:[{id:"1",name:"Test",qty:1,price:100}]})}
    ]),
    /simulated KV delete outage/
  );
  assert.equal(d1Deleted, false);
  assert.ok(await kv.get("order-fallback:" + orderId, "json"));
});
