const CATALOG = {
  "1": { name: "Broasted Original", price: 289 },
  "2": { name: "Куриное крыло", price: 119 },
  "3": { name: "Куриная ножка", price: 179 },
  "4": { name: "Broasted Box", price: 499 },
  "5": { name: "Chicken Burger", price: 329 },
  "6": { name: "Картофель фри", price: 149 },
  "7": { name: "BBQ", price: 49 },
  "8": { name: "Cola 0,5 л", price: 119 }
};

const corsHeaders = (origin) => ({
  "Access-Control-Allow-Origin": origin,
  "Access-Control-Allow-Methods": "POST, OPTIONS, GET",
  "Access-Control-Allow-Headers": "Content-Type",
  "Vary": "Origin"
});

function json(data, status, origin) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...corsHeaders(origin) }
  });
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"]/g, ch => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;"
  }[ch]));
}

async function hmac(keyBytes, message) {
  const key = await crypto.subtle.importKey(
    "raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message)));
}

function hex(bytes) {
  return [...bytes].map(b => b.toString(16).padStart(2, "0")).join("");
}

async function verifyTelegramInitData(initData, botToken) {
  if (!initData || !botToken) return null;
  const params = new URLSearchParams(initData);
  const receivedHash = params.get("hash");
  if (!receivedHash) return null;
  params.delete("hash");
  const authDate = Number(params.get("auth_date") || 0);
  const now = Math.floor(Date.now() / 1000);
  if (!authDate || authDate > now + 60 || now - authDate > 86400) return null;

  const dataCheckString = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => key + "=" + value)
    .join("\n");

  const secretKey = await hmac(new TextEncoder().encode("WebAppData"), botToken);
  const calculatedHash = hex(await hmac(secretKey, dataCheckString));
  if (calculatedHash.length !== receivedHash.length) return null;
  let diff = 0;
  for (let i = 0; i < calculatedHash.length; i++) {
    diff |= calculatedHash.charCodeAt(i) ^ receivedHash.charCodeAt(i);
  }
  if (diff !== 0) return null;

  try {
    return JSON.parse(params.get("user") || "null");
  } catch {
    return null;
  }
}

async function telegramCall(env, method, payload) {
  const response = await fetch("https://api.telegram.org/bot" + env.BOT_TOKEN + "/" + method, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result.ok) {
    const description = String(result.description || "Telegram API request failed").slice(0, 240);
    throw new Error("Telegram API " + response.status + ": " + description);
  }
  return result.result;
}

async function handleTelegramWebhook(request, env) {
  if (!env.WEBHOOK_SECRET || request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET) {
    return new Response("Forbidden", { status: 403 });
  }
  if (!env.PHONE_BOOK || !env.BOT_TOKEN) return new Response("Not configured", { status: 503 });

  let update;
  try { update = await request.json(); } catch { return new Response("Bad request", { status: 400 }); }
  const message = update?.message;
  const contact = message?.contact;
  const sender = message?.from;
  if (!message || !sender?.id || message.chat?.type !== "private") return new Response("OK");
  if (!contact) return new Response("OK");

  // Accept only the sender's own Telegram contact, never a contact forwarded from another person.
  if (!contact.user_id || Number(contact.user_id) !== Number(sender.id) || !contact.phone_number) {
    await telegramCall(env, "sendMessage", {
      chat_id: sender.id,
      text: "Не удалось подтвердить номер. Нажмите кнопку и отправьте именно свой контакт."
    }).catch(() => {});
    return new Response("OK");
  }

  const phone = String(contact.phone_number).trim().slice(0, 40);
  await env.PHONE_BOOK.put("telegram:" + sender.id, JSON.stringify({
    telegramId: String(sender.id),
    phone,
    verifiedAt: new Date().toISOString()
  }));
  await telegramCall(env, "sendMessage", {
    chat_id: sender.id,
    text: "✅ Номер подтверждён. Вернитесь в мини-приложение BROASTED — регистрация продолжится автоматически.",
    reply_markup: { remove_keyboard: true }
  }).catch(() => {});
  return new Response("OK");
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin") || "";
    const allowedOrigin = env.ALLOWED_ORIGIN || "https://j86dkqg8nm-lab.github.io";

    if (url.pathname === "/api/setup-webhook" && request.method === "GET") {
      if (!env.BOT_TOKEN || !env.WEBHOOK_SECRET) {
        return json({ ok: false, error: "Webhook secrets are not configured" }, 503, allowedOrigin);
      }
      try {
        const configured = await telegramCall(env, "setWebhook", {
          url: "https://broasted-orders-api.j86dkqg8nm.workers.dev/api/telegram-webhook",
          secret_token: env.WEBHOOK_SECRET,
          allowed_updates: ["message"]
        });
        return json({ ok: true, webhookConfigured: Boolean(configured) }, 200, allowedOrigin);
      } catch (error) {
        const detail = String(error?.message || "Unknown Telegram API error").slice(0, 240);
        return json({ ok: false, error: "Telegram could not register the webhook", detail }, 502, allowedOrigin);
      }
    }

    if (url.pathname === "/api/telegram-webhook" && request.method === "POST") {
      return handleTelegramWebhook(request, env);
    }
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(allowedOrigin) });
    }
    if (origin && origin !== allowedOrigin) return json({ ok: false, error: "Origin not allowed" }, 403, allowedOrigin);

    if (url.pathname === "/api/health" && request.method === "GET") {
      return json({ ok: true, service: "BROASTED API", phoneVerification: Boolean(env.PHONE_BOOK) }, 200, allowedOrigin);
    }

    if (url.pathname === "/api/request-phone" && request.method === "POST") {
      if (!env.BOT_TOKEN || !env.PHONE_BOOK) return json({ ok: false, error: "Проверка телефона ещё не настроена на сервере" }, 503, allowedOrigin);
      let body;
      try { body = await request.json(); } catch { return json({ ok: false, error: "Некорректный запрос" }, 400, allowedOrigin); }
      const user = await verifyTelegramInitData(body.initData, env.BOT_TOKEN);
      if (!user?.id) return json({ ok: false, error: "Откройте приложение через Telegram" }, 401, allowedOrigin);
      const saved = await env.PHONE_BOOK.get("telegram:" + user.id, "json");
      if (saved?.phone) return json({ ok: true, verified: true, phone: saved.phone }, 200, allowedOrigin);
      try {
        await telegramCall(env, "sendMessage", {
          chat_id: user.id,
          text: "Для регистрации в BROASTED подтвердите номер телефона. Нажмите кнопку ниже и отправьте свой контакт.",
          reply_markup: {
            keyboard: [[{ text: "📱 Поделиться моим номером", request_contact: true }]],
            resize_keyboard: true,
            one_time_keyboard: true
          }
        });
      } catch {
        return json({ ok: false, error: "Не удалось написать вам. Сначала откройте чат с @BroastedZakaz_bot и нажмите «Старт», затем повторите." }, 502, allowedOrigin);
      }
      return json({ ok: true, verified: false, message: "Запрос отправлен в чат с ботом" }, 200, allowedOrigin);
    }

    if (url.pathname === "/api/phone-status" && request.method === "POST") {
      if (!env.BOT_TOKEN || !env.PHONE_BOOK) return json({ ok: false, error: "Проверка телефона ещё не настроена на сервере" }, 503, allowedOrigin);
      let body;
      try { body = await request.json(); } catch { return json({ ok: false, error: "Некорректный запрос" }, 400, allowedOrigin); }
      const user = await verifyTelegramInitData(body.initData, env.BOT_TOKEN);
      if (!user?.id) return json({ ok: false, error: "Откройте приложение через Telegram" }, 401, allowedOrigin);
      const saved = await env.PHONE_BOOK.get("telegram:" + user.id, "json");
      return json({ ok: true, verified: Boolean(saved?.phone), phone: saved?.phone || null }, 200, allowedOrigin);
    }

    if (url.pathname !== "/api/orders" || request.method !== "POST") {
      return json({ ok: false, error: "Not found" }, 404, allowedOrigin);
    }
    if (!env.BOT_TOKEN || !env.ADMIN_CHAT_ID || !env.PHONE_BOOK) {
      return json({ ok: false, error: "Сервис заказов ещё не настроен" }, 503, allowedOrigin);
    }

    let body;
    try { body = await request.json(); } catch {
      return json({ ok: false, error: "Некорректные данные заказа" }, 400, allowedOrigin);
    }
    const user = await verifyTelegramInitData(body.initData, env.BOT_TOKEN);
    if (!user || !user.id) {
      return json({ ok: false, error: "Откройте приложение через Telegram и попробуйте снова" }, 401, allowedOrigin);
    }
    const verifiedContact = await env.PHONE_BOOK.get("telegram:" + user.id, "json");
    if (!verifiedContact?.phone) {
      return json({ ok: false, error: "Сначала подтвердите свой номер через Telegram" }, 403, allowedOrigin);
    }
    const submittedPhoneDigits = String(body.phone || "").replace(/\\D/g, "");
    const verifiedPhoneDigits = String(verifiedContact.phone).replace(/\\D/g, "");
    if (!submittedPhoneDigits || submittedPhoneDigits !== verifiedPhoneDigits) {
      return json({ ok: false, error: "Номер телефона не совпадает с подтверждённым Telegram-контактом" }, 403, allowedOrigin);
    }
    const customer = String(body.customer || "").trim().slice(0, 80);
    const phone = String(verifiedContact.phone).trim().slice(0, 40);
    const address = String(body.address || "").trim().slice(0, 240);
    const comment = String(body.comment || "").trim().slice(0, 500);
    const mode = body.mode === "delivery" ? "delivery" : "pickup";
    if (!customer || !phone || (mode === "delivery" && !address)) {
      return json({ ok: false, error: "Заполните имя, телефон и адрес доставки" }, 400, allowedOrigin);
    }
    if (!Array.isArray(body.items) || body.items.length < 1 || body.items.length > 20) {
      return json({ ok: false, error: "Корзина пуста или содержит слишком много позиций" }, 400, allowedOrigin);
    }

    const items = [];
    let total = 0;
    for (const row of body.items) {
      const id = String(row.id);
      const qty = Number(row.qty);
      const product = CATALOG[id];
      if (!product || !Number.isInteger(qty) || qty < 1 || qty > 20) {
        return json({ ok: false, error: "В заказе обнаружена некорректная позиция" }, 400, allowedOrigin);
      }
      items.push({ ...product, qty });
      total += product.price * qty;
    }

    const orderId = "BR-" + Date.now().toString().slice(-8);
    const lines = items.map(item =>
      "• " + escapeHtml(item.name) + " × " + item.qty + " — " + (item.price * item.qty).toLocaleString("ru-RU") + " ₽"
    ).join("\n");
    const message = [
      "🍗 <b>НОВЫЙ ЗАКАЗ BROASTED</b>",
      "Номер: <b>" + orderId + "</b>",
      "",
      lines,
      "",
      "Итого: <b>" + total.toLocaleString("ru-RU") + " ₽</b>",
      "Получение: <b>" + (mode === "pickup" ? "Самовывоз" : "Доставка") + "</b>",
      mode === "delivery" ? "Адрес: " + escapeHtml(address) : "Адрес самовывоза: ул. Крыленко, 1С",
      "Имя: " + escapeHtml(customer),
      "Телефон: " + escapeHtml(phone),
      comment ? "Комментарий: " + escapeHtml(comment) : "",
      "",
      "Telegram ID клиента: " + user.id
    ].filter(Boolean).join("\n");

    let telegramResponse;
    try {
      telegramResponse = await fetch("https://api.telegram.org/bot" + env.BOT_TOKEN + "/sendMessage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: env.ADMIN_CHAT_ID,
          text: message,
          parse_mode: "HTML",
          disable_web_page_preview: true
        })
      });
    } catch {
      return json({ ok: false, error: "Не удалось связаться с Telegram. Заказ не отправлен." }, 502, allowedOrigin);
    }
    const telegramResult = await telegramResponse.json().catch(() => ({}));
    if (!telegramResponse.ok || !telegramResult.ok) {
      return json({ ok: false, error: "Telegram не принял уведомление. Проверьте настройки бота." }, 502, allowedOrigin);
    }
    return json({ ok: true, orderId, total }, 200, allowedOrigin);
  }
};
