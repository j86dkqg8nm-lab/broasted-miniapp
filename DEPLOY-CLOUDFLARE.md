# BROASTED — текущая конфигурация Cloudflare

Этот документ описывает уже существующую конфигурацию проекта. Не создавай новые Worker, D1 или KV namespace поверх production и не меняй Telegram webhook без проверки текущего состояния.

## Production

- Mini App: https://broasted-miniapp-test.pages.dev/
- Worker API: https://broasted-orders-api.j86dkqg8nm.workers.dev/
- Telegram bot: https://t.me/BroastedZakaz_bot
- GitHub: https://github.com/j86dkqg8nm-lab/broasted-miniapp
- Pages project: broasted-miniapp-test
- Worker: broasted-orders-api
- D1 database: BROASTED_HISTORY
- KV namespace binding: PHONE_BOOK

## Назначение хранилищ

- D1 / HISTORY_DB — основное хранилище меню, изображений, настроек, ролей, заказов и профилей.
- KV / PHONE_BOOK — временные данные, служебные маркеры и fallback-записи на случай недоступности D1.
- Не считай KV основным хранилищем телефонных номеров или заказов: текущий код сначала использует D1.

## Worker bindings

В Cloudflare Worker должны существовать:
- Secret BOT_TOKEN.
- Secret WEBHOOK_SECRET.
- Secret ADMIN_CHAT_ID.
- Variable ALLOWED_ORIGIN = https://broasted-miniapp-test.pages.dev,https://j86dkqg8nm-lab.github.io
- Variable MINI_APP_URL = https://broasted-miniapp-test.pages.dev/
- D1 binding HISTORY_DB с database_id из wrangler.toml.
- KV binding PHONE_BOOK с namespace id из wrangler.toml.

Секреты доступны только в Cloudflare Secrets. Не помещай их в GitHub, файлы проекта или сообщения. После передачи проекта новому владельцу нужно установить собственные секреты в его Cloudflare account.

## Публикация

### Frontend
Cloudflare Pages публикует ветку main из GitHub автоматически. После push проверь deployment в Pages project broasted-miniapp-test. Не меняй production URL без одновременного обновления MINI_APP_URL, ALLOWED_ORIGIN и настроек Telegram Mini App.

### Worker
Worker публикуется отдельно из файла worker/index.js. Конфигурация привязок и cron находится в wrangler.toml. Перед wrangler deploy проверь аккаунт, имя Worker и все IDs ресурсов: Wrangler синхронизирует конфигурацию с production.

Cron настроен на каждую минуту: * * * * *. После deploy проверь Worker settings, secrets, bindings и schedules. Не удаляй и не перевыпускай webhook secret без обновления webhook в Telegram.

## Telegram webhook

У бота один активный webhook. Не запускай setWebhook вслепую: сначала проверь текущий URL и наличие secret_token. Если Worker меняется, сохрани тот же endpoint и передай secret_token, соответствующий WEBHOOK_SECRET. Секрет не показывай в логах или переписке.

## Тестовый режим и ограничения

- Оплата остаётся демонстрационной: подтверждение не списывает реальные деньги и не принимает реквизиты карты.
- Реальный эквайринг, фискализация и платёжные webhooks не подключены.
- Интеграция внешней курьерской службы не подключена.
- Доставка ограничена зонами, которые задаются в админ-панели; координаты проверяются сервером.
- Геокодирование зависит от доступности бесплатного внешнего сервиса.
- Не запускай приложение для реального коммерческого приёма платежей до отдельной интеграции и проверки правовых требований.

## Приёмка и передача

- Подробная инструкция: docs/HANDOFF.md.
- Ручная приёмка: docs/QA-CHECKLIST.md.
- Автоматические проверки: GitHub Actions workflow Validate BROASTED.
- JSON/CSV экспорт доступен только владельцу из админ-панели.
- Полный SQL backup D1 нужно делать отдельно и проверять восстановлением на тестовой базе.

Перед передачей не отдавай личный пароль аккаунта. Используй официальное приглашение участника или перенос ресурсов в аккаунт нового владельца.
