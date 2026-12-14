# BROASTED order concurrency QA

These checks are for a dedicated test environment. Do not run them against a live restaurant with real stock or customer notifications.

## Automated checks

- Submit the same checkout payload twice with the same `idempotencyKey`: the API must return the same `orderId` and create only one order row.
- Reuse the same key with a changed payload: the API must reject it with HTTP 409.
- Submit two different keys: they must produce two distinct orders.
- Race two status updates that both expect `pending`: exactly one conditional D1 update may change the row; the other must report a conflict.
- Race two cancellation actions for an order with a stock reservation: the stock reservation must be released no more than once.
- Verify idempotency receipts expire after 24 hours and contain no customer name, phone, address, or order contents.

## Manual end-to-end checks still required

1. Place a demo order in Telegram and confirm the buyer and admin receive the expected messages.
2. Simulate a lost HTTP response after the server saves the order, then retry with the same key; confirm the original order is returned and no second admin message is generated.
3. Press two conflicting admin status buttons quickly; confirm only one transition succeeds and the UI refreshes to the saved status.
4. Cancel a test order with a stock reservation and verify the stock is restored once.
5. Complete a test order, confirm the Excel archive, and verify detailed server data is cleaned up while the short-lived idempotency receipt remains until its retention period ends.

Passing the repository syntax checks does not replace these end-to-end tests.