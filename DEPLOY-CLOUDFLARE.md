# Сервер BROASTED: заказы и подтверждение телефона

Сервер размещается отдельно от GitHub Pages. В проекте подготовлен Cloudflare Worker. Он проверяет подпись Telegram Mini App, отправляет тестовые уведомления о заказах и подтверждает номер телефона через контакт, которым пользователь делится с ботом.

## Важно
- Настройку Cloudflare, токена бота и вебхука должен выполнять совершеннолетний владелец/уполномоченный представитель. Не используйте чужие данные и не отправляйте токен бота в переписку.
- До запуска на реальных клиентах владелец ресторана должен утвердить обработку имени, телефона и адреса, текст политики конфиденциальности и порядок доступа сотрудников к заказам.
- Номер телефона хранится в Cloudflare KV, привязанный к Telegram ID. Сервер принимает только контакт, у которого `contact.user_id` совпадает с отправителем сообщения.
- У Telegram-бота может быть только один активный webhook. Если бот уже подключён к конструктору/другому сервису, переключение webhook на этот Worker прекратит получение обновлений тем сервисом. Сначала нужно согласовать перенос всей логики бота.
- Оплата, курьерская доставка и постоянная база заказов пока не реализованы.
- Каталог и цены в Worker демонстрационные.

## 1. Развернуть Worker
1. Взрослый владелец аккаунта открывает Cloudflare Dashboard → Workers & Pages.
2. Подключает GitHub-репозиторий `j86dkqg8nm-lab/broasted-miniapp`.
3. Имя Worker: `broasted-orders-api`. Файл запуска: `worker/index.js`.
4. После публикации Cloudflare покажет адрес вида `https://broasted-orders-api.<subdomain>.workers.dev`.

## 2. Создать хранилище телефонов
1. В Cloudflare Dashboard открыть Storage & Databases → KV.
2. Создать namespace, например `broasted-phone-book`.
3. Открыть Worker → Settings → Bindings → Add → KV Namespace.
4. Variable name указать строго `PHONE_BOOK`, выбрать созданный namespace.
5. Сохранить и повторно развернуть Worker.

## 3. Добавить переменные и секреты
В Worker → Settings → Variables and Secrets добавьте:
- Secret `BOT_TOKEN`: токен из BotFather. Хранить только в Cloudflare.
- Secret `WEBHOOK_SECRET`: случайная строка из латинских букв, цифр, дефисов или подчёркиваний; не публиковать.
- Variable `ADMIN_CHAT_ID`: Telegram ID сотрудника для уведомлений о тестовых заказах.
- Variable `ALLOWED_ORIGIN`: `https://j86dkqg8nm-lab.github.io,https://broasted-miniapp-test.pages.dev` (comma-separated allowlist; both the legacy GitHub Pages site and the Cloudflare Pages site remain accepted during migration).
- Variable `MINI_APP_URL`: `https://broasted-miniapp-test.pages.dev/` (Cloudflare Pages URL used in Telegram messages that open the BROASTED Mini App; update the BotFather menu-button URL separately if it is configured there).

## 4. Подключить Telegram webhook — только после проверки текущей настройки бота
Webhook принимает сообщения с контактами. Telegram отправляет обновления только на один активный webhook для бота. Если бот уже использует сторонний конструктор или сервис автоответов, сначала нужно перенести/объединить его функции, иначе они перестанут работать.

Когда владелец подтвердит, что текущий webhook можно заменить, установите адрес:
`https://<worker-host>/api/telegram-webhook`

Для установки используется метод Telegram Bot API `setWebhook` с параметрами:
- `url`: адрес выше;
- `secret_token`: то же значение, что сохранено в Cloudflare как `WEBHOOK_SECRET`;
- `allowed_updates`: `["message"]`.

Не вставляйте токен бота или секрет в публичные чаты, скриншоты или GitHub.

## 5. Проверка
- `GET /api/health` должен вернуть `ok: true` и `phoneVerification: true`.
- Запрос телефона доступен по `POST /api/request-phone`, проверка статуса — `POST /api/phone-status`. Оба запроса требуют действительный Telegram Mini App `initData`.
- Вебхук принимает только обновления с правильным `X-Telegram-Bot-Api-Secret-Token`.
- После подтверждения контакта номер сохраняется в KV по Telegram ID.

## 6. Подключить адрес Worker к Mini App
После развёртывания укажем реальный адрес Worker в настройках фронтенда. Не подставляйте примерный адрес.

До завершения настройки проверяйте только на тестовом профиле. Не принимайте реальные заказы.
