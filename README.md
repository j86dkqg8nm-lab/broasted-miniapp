# BROASTED — Telegram Mini App и API

Рабочее приложение заказа BROASTED: Telegram Mini App с каталогом, корзиной, самовывозом и доставкой в заданной зоне, личным кабинетом и административной панелью.

## Архитектура
- index.html, app.js, assets/, demo-payment.html — интерфейс Mini App и тестовая платёжная страница.
- Cloudflare Pages — публикация фронтенда из ветки main.
- worker/index.js — Cloudflare Worker API, Telegram webhook и плановые задачи.
- Cloudflare D1 (HISTORY_DB) — каталог, изображения, настройки, администраторы и история заказов.
- Cloudflare KV (PHONE_BOOK) — временные данные, резервные записи заказов и служебные маркеры.
- wrangler.toml — конфигурация Worker, привязки D1/KV и cron.

## Возможности
- Подтверждение телефона через собственный контакт Telegram.
- Каталог с фотографиями, составом, КБЖУ, категориями, остатками и стоп-листом.
- Корзина с сохранением на устройстве.
- Самовывоз и доставка только внутри опубликованной зоны на карте.
- Проверка зоны доставки на сервере по координатам.
- Личный кабинет, статусы и история заказов.
- Админ-панель с ролями, заказами, меню, остатками, расписанием и зонами.
- Уведомления клиенту и администраторам через Telegram.
- Демо-оплата без реального списания денег.
- Обезличенный экспорт данных владельцем в JSON и CSV.
- Плановая очистка персональных данных и повторная доставка уведомлений.

## Публикация
- GitHub repository: j86dkqg8nm-lab/broasted-miniapp.
- Cloudflare Pages project: broasted-miniapp-test.
- Cloudflare Worker: broasted-orders-api.
- Production app: https://broasted-miniapp-test.pages.dev/
- Telegram bot: https://t.me/BroastedZakaz_bot

## Передача и проверка
- Руководство по передаче проекта: docs/HANDOFF.md
- Чек-лист проверки перед запуском: docs/QA-CHECKLIST.md

Секреты Telegram и другие ключи хранятся только в Cloudflare Secrets. Не добавляй токены, пароли, номера телефонов или клиентские данные в GitHub.
