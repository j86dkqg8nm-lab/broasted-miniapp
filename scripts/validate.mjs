import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";

const read = (path) => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const worker = read("worker/index.js");
const app = read("app.js");
const html = read("index.html");
const payment = read("demo-payment.html");

assert.ok(html.includes("./app.js"), "index.html must load app.js");
assert.ok(worker.includes('url.pathname === "/api/admin/stock"'), "stock API route must be dispatched");
assert.ok(worker.includes('url.pathname === "/api/admin/export"'), "owner export API route must be dispatched");
assert.ok(worker.includes('if (pathname === "/api/admin/export")'), "export handler must exist");
assert.ok(worker.includes('if (!access.owner) return { status: 403'), "sensitive export must be owner-only");
assert.ok(worker.includes("personalCustomerDataIncluded: false"), "export must declare PII exclusion");
assert.ok(worker.includes("verifyTelegramInitData(body.initData"), "API must verify Telegram initData");
assert.ok(worker.includes('request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET'), "webhook must validate Telegram secret");
assert.ok(worker.includes("deliveryPointInGeometry(point"), "delivery must be checked server-side against the zone");
assert.ok(html.includes('id="corpusInput"') && html.includes(">Парадная</label>"), "delivery form must collect building corpus and entrance as paradnaya");
assert.ok(app.includes("corpus:corpusInput.value.trim()") && worker.includes("const corpus = String(input.corpus || \"\"").replace("const corpus = String(input.corpus || \"\"","const corpus = String(input.corpus || \"\""), "delivery corpus must be persisted from the form through the API");
assert.ok(worker.includes('deliveryDetails.corpus ? "корпус "') && worker.includes('deliveryDetails.entrance ? "парадная "'), "server order address must include corpus and paradnaya");
assert.ok(worker.includes("async function adjustOrderStock"), "finite stock must be reserved atomically");
assert.ok(worker.includes("stockReservations, stockReleased: false"), "orders must remember reserved stock");
assert.ok(worker.includes('nextStatus === "cancelled" && !order.stockReleased'), "cancellation must restore reserved stock");
assert.ok(worker.includes('body.demoPaymentConfirmed !== true || body.paymentMode !== "demo"'), "orders must remain demo-payment gated");
assert.ok(app.includes('adminApi("/api/admin/export")'), "frontend must call the export API");
assert.ok(html.includes('id="exportData"') && html.includes('id="exportOrdersCsv"'), "owner export controls must exist");
assert.ok(payment.includes("Деньги не списываются"), "demo page must disclose no real charge");
assert.ok(!/Photon/i.test(worker), "deprecated Photon geocoder should not be used by Worker");
for (const path of ["README.md", "wrangler.toml", "docs/HANDOFF.md", "docs/QA-CHECKLIST.md"]) {
  assert.ok(existsSync(new URL("../" + path, import.meta.url)), path + " must exist");
}
console.log("BROASTED static checks passed.");
