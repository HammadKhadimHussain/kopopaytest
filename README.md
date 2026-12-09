# Kopopay

Wallet and payments service. Amounts are whole minor units (kobo for NGN, cents for USD). The balance is the sum of a double-entry ledger.

## Run

```bash
copy .env.example .env
npm install
npm run migrate
npm run seed
npm start
```

API: `http://localhost:3000`

```bash
npm test
npm run typecheck
```

Seeded users:

| Id | User | Currency | Balance |
| --- | --- | --- | --- |
| 1 | Ada Lovelace | NGN | 500000 |
| 2 | Grace Hopper | NGN | 0 |
| 3 | Katherine Johnson | USD | 10000 |

`.env` holds `PORT`, `DATABASE_FILE`, and `PROVIDER_WEBHOOK_SECRET`. The test webhook secret is `whsec_test_4f8c2a91e6b7`.

## Architecture

MVC.

- **Model** — `models/Wallet.ts` and `models/Payment.ts` own the rules and the database writes.
- **Controller** — `controllers/WalletController.ts` and `controllers/PaymentController.ts` read the request and call the model.
- **Routes** — `routes/api.ts` maps the URLs. `app.ts` mounts them with `app.use`.

`index.ts` only starts the process. `config/env.ts` reads `.env`. `config/database.ts` holds the Knex connection. `config/log.ts` writes `logs/app.log`. `errors/` maps failures to error codes.

Stack: Node.js, TypeScript, Express, Knex, SQLite.

Each ledger row debits one account and credits another by the same amount. Two transfers from one wallet share one `BEGIN IMMEDIATE` transaction, so the second one waits and cannot overdraw. The same `Idempotency-Key` and body returns the first response. The same key with a different body returns 409.

A webhook is signed with HMAC-SHA256 of the raw body. A repeated event id is ignored. A refund can arrive before success, and the wallet is credited once for the net amount. If the user already spent the money, the refund still posts and the balance goes negative. That is the debt, and later transfers stay blocked until a credit covers it.

`POST /reconciliation` compares the day's successful top-ups with a provider JSON file.

## Postman

Base URL: `http://localhost:3000`. For JSON calls set Body to **raw** and type **JSON** and also attach the postman collection.

### Get a wallet

`GET http://localhost:3000/wallets/1`

No body. Response:

```json
{ "userId": 1, "currency": "NGN", "balanceMinor": 500000 }
```

### Transfer

`POST http://localhost:3000/transfers`

Header: `Idempotency-Key` = `transfer-1`

```json
{
  "fromUserId": 1,
  "toUserId": 2,
  "amountMinor": 250000,
  "currency": "NGN"
}
```

Send it again with the same key and the same body. You get the first response, and the balance moves once. Change `amountMinor` and keep the key to get `409`.

### Top-up

`POST http://localhost:3000/topups`

```json
{
  "userId": 1,
  "amountMinor": 100000,
  "currency": "NGN"
}
```

Copy `providerReference` from the response. The wallet is still unchanged until the webhook succeeds.

### Webhook

`POST http://localhost:3000/webhooks/provider`

Header: `Content-Type` = `application/json`

Body, with the reference you just copied:

```json
{
  "id": "evt_1",
  "type": "succeeded",
  "providerReference": "prv_paste_here",
  "amountMinor": 100000
}
```

In the request's **Scripts → Pre-request** tab, paste this so Postman signs the raw body:

```javascript
const secret = 'whsec_test_4f8c2a91e6b7';
const hash = CryptoJS.HmacSHA256(pm.request.body.raw, secret).toString(CryptoJS.enc.Hex);
pm.request.headers.upsert({ key: 'X-Provider-Signature', value: hash });
```

`type` can be `succeeded`, `refunded`, or `partially_refunded`. A full refund uses the original amount. A partial refund must be smaller. Send the same `id` again and the response is `{ "received": true, "duplicate": true }`.

### Reconciliation

`POST http://localhost:3000/reconciliation`

```json
{
  "date": "2026-12-09",
  "reportPath": "fixtures/provider-report.json"
}
```

Use the UTC day the top-up succeeded. The response lists `missingOnOurSide`, `missingOnProvider`, and `amountMismatches`. The fixture is a sample, so those lists will not be empty.

## Errors

| Code | Status | When |
| --- | --- | --- |
| `VALIDATION_ERROR` | 422 | Bad id, date, or JSON |
| `INVALID_AMOUNT` | 422 | Amount is missing, fractional, or not positive |
| `INVALID_CURRENCY` | 422 | Currency is not NGN or USD |
| `IDEMPOTENCY_KEY_REQUIRED` | 422 | Transfer has no Idempotency-Key |
| `INVALID_WEBHOOK` | 422 | Webhook body, id, type, or reference is invalid |
| `INVALID_REPORT` | 422 | Provider report is missing, unreadable, or does not match the date |
| `INVALID_SIGNATURE` | 401 | Webhook signature does not match the raw body |
| `WALLET_NOT_FOUND` | 404 | User has no wallet |
| `UNKNOWN_TOPUP` | 404 | Webhook reference does not match a top-up |
| `INSUFFICIENT_FUNDS` | 422 | Transfer would take the wallet below zero |
| `CURRENCY_MISMATCH` | 422 | Wallets or the requested currency disagree |
| `SELF_TRANSFER` | 422 | Sender and recipient are the same user |
| `AMOUNT_MISMATCH` | 422 | Provider amount does not match the top-up |
| `REFUND_EXCEEDS_PAYMENT` | 422 | Refunds would pass the original amount |
| `IDEMPOTENCY_MISMATCH` | 409 | Same key, different body |
| `IDEMPOTENCY_IN_PROGRESS` | 503 | The first request with this key is still running |

## Production

- Move to Postgres and lock the account rows with `SELECT ... FOR UPDATE`.
- Add auth on transfers, top-ups, and reconciliation. Keep the webhook public and check the HMAC. Rotate the secret.
- Store the raw webhook, answer the provider, then apply it on a worker.
- Let a retry finish an idempotency key left in `processing` after a crash.
- Do not run more than one app process on this SQLite file.


# for env
if the you want to change the values then rename the .env.example to .env