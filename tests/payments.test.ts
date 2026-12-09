import { createHmac } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { config } from '../config/env';
import { createUser, hashRequest } from '../models/Wallet';
import { setup } from './helpers';

function sign(raw: string, secret = config.webhookSecret): string {
  return createHmac('sha256', secret).update(raw).digest('hex');
}

function postWebhook(
  app: Parameters<typeof request>[0],
  event: unknown,
  signature = sign(JSON.stringify(event)),
) {
  const raw = JSON.stringify(event);
  return request(app)
    .post('/webhooks/provider')
    .set('Content-Type', 'application/json')
    .set('X-Provider-Signature', signature)
    .send(raw);
}

describe('transfers', () => {
  it('returns the first response when the same Idempotency-Key is retried', async () => {
    const ctx = await setup();
    try {
      const sender = await createUser({ name: 'Sender', currency: 'NGN', openingMinor: 1_000 });
      const recipient = await createUser({ name: 'Recipient', currency: 'NGN' });
      const body = {
        fromUserId: sender.userId,
        toUserId: recipient.userId,
        amountMinor: 100,
        currency: 'NGN',
      };

      const first = await request(ctx.app).post('/transfers').set('Idempotency-Key', 'retry-1').send(body);
      const second = await request(ctx.app).post('/transfers').set('Idempotency-Key', 'retry-1').send(body);

      expect(first.status).toBe(201);
      expect(second.status).toBe(first.status);
      expect(second.body).toEqual(first.body);
      expect(await ctx.db('ledger_entries').where({ kind: 'transfer' })).toHaveLength(1);

      const wallet = await request(ctx.app).get(`/wallets/${sender.userId}`);
      expect(wallet.body.balanceMinor).toBe(900);

      const [parallelA, parallelB] = await Promise.all([
        request(ctx.app).post('/transfers').set('Idempotency-Key', 'retry-parallel').send(body),
        request(ctx.app).post('/transfers').set('Idempotency-Key', 'retry-parallel').send(body),
      ]);
      expect(parallelA.status).toBe(201);
      expect(parallelB.status).toBe(201);
      expect(parallelB.body).toEqual(parallelA.body);
      expect(await ctx.db('ledger_entries').where({ kind: 'transfer' })).toHaveLength(2);
      const afterParallel = await request(ctx.app).get(`/wallets/${sender.userId}`);
      expect(afterParallel.body.balanceMinor).toBe(800);
    } finally {
      await ctx.close();
    }
  });

  it('returns the in-progress response and does not start a second transfer', async () => {
    const ctx = await setup();
    try {
      const sender = await createUser({ name: 'Sender', currency: 'NGN', openingMinor: 1_000 });
      const recipient = await createUser({ name: 'Recipient', currency: 'NGN' });
      const body = {
        fromUserId: sender.userId,
        toUserId: recipient.userId,
        amountMinor: 100,
        currency: 'NGN',
      };
      const canned = {
        id: 999,
        fromUserId: sender.userId,
        toUserId: recipient.userId,
        amountMinor: 100,
        currency: 'NGN',
      };
      const key = 'still-running';
      const timestamp = new Date().toISOString();

      await ctx.db('idempotency_keys').insert({
        idempotency_key: key,
        request_hash: hashRequest(body),
        status: 'processing',
        response_status: null,
        response_body: null,
        created_at: timestamp,
        updated_at: timestamp,
      });

      const pending = request(ctx.app).post('/transfers').set('Idempotency-Key', key).send(body);
      await new Promise((resolve) => setTimeout(resolve, 40));
      await ctx.db('idempotency_keys').where({ idempotency_key: key }).update({
        status: 'completed',
        response_status: 201,
        response_body: JSON.stringify(canned),
        updated_at: new Date().toISOString(),
      });

      const response = await pending;
      expect(response.status).toBe(201);
      expect(response.body).toEqual(canned);
      expect(await ctx.db('ledger_entries').where({ kind: 'transfer' })).toHaveLength(0);
      const wallet = await request(ctx.app).get(`/wallets/${sender.userId}`);
      expect(wallet.body.balanceMinor).toBe(1_000);
    } finally {
      await ctx.close();
    }
  });

  it('rejects the same Idempotency-Key when the body is different', async () => {
    const ctx = await setup();
    try {
      const sender = await createUser({ name: 'Sender', currency: 'NGN', openingMinor: 1_000 });
      const recipient = await createUser({ name: 'Recipient', currency: 'NGN' });
      const body = {
        fromUserId: sender.userId,
        toUserId: recipient.userId,
        amountMinor: 100,
        currency: 'NGN',
      };

      const first = await request(ctx.app).post('/transfers').set('Idempotency-Key', 'once').send(body);
      const conflict = await request(ctx.app)
        .post('/transfers')
        .set('Idempotency-Key', 'once')
        .send({ ...body, amountMinor: 50 });

      expect(first.status).toBe(201);
      expect(conflict.status).toBe(409);
      expect(conflict.body.error.code).toBe('IDEMPOTENCY_MISMATCH');
      expect(await ctx.db('ledger_entries').where({ kind: 'transfer' })).toHaveLength(1);
    } finally {
      await ctx.close();
    }
  });

  it('stops two simultaneous transfers from overdrawing a wallet', async () => {
    const ctx = await setup();
    try {
      const sender = await createUser({ name: 'Sender', currency: 'NGN', openingMinor: 1_000 });
      const firstRecipient = await createUser({ name: 'Ada', currency: 'NGN' });
      const secondRecipient = await createUser({ name: 'Grace', currency: 'NGN' });
      const base = { fromUserId: sender.userId, amountMinor: 1_000, currency: 'NGN' };

      const [first, second] = await Promise.all([
        request(ctx.app)
          .post('/transfers')
          .set('Idempotency-Key', 'draw-1')
          .send({ ...base, toUserId: firstRecipient.userId }),
        request(ctx.app)
          .post('/transfers')
          .set('Idempotency-Key', 'draw-2')
          .send({ ...base, toUserId: secondRecipient.userId }),
      ]);

      const statuses = [first.status, second.status].sort((left, right) => left - right);
      expect(statuses).toEqual([201, 422]);
      const rejected = first.status === 422 ? first : second;
      expect(rejected.body.error.code).toBe('INSUFFICIENT_FUNDS');
      expect(await ctx.db('ledger_entries').where({ kind: 'transfer' })).toHaveLength(1);

      const senderWallet = await request(ctx.app).get(`/wallets/${sender.userId}`);
      const firstWallet = await request(ctx.app).get(`/wallets/${firstRecipient.userId}`);
      const secondWallet = await request(ctx.app).get(`/wallets/${secondRecipient.userId}`);
      expect(senderWallet.body.balanceMinor).toBe(0);
      expect(
        [firstWallet.body.balanceMinor, secondWallet.body.balanceMinor].sort(
          (left: number, right: number) => left - right,
        ),
      ).toEqual([0, 1_000]);
    } finally {
      await ctx.close();
    }
  });
});

describe('provider webhooks', () => {
  it('applies an out-of-order refund before success exactly once', async () => {
    const ctx = await setup();
    try {
      const user = await createUser({ name: 'Payer', currency: 'NGN' });
      const full = await request(ctx.app)
        .post('/topups')
        .send({ userId: user.userId, amountMinor: 1_000, currency: 'NGN' });
      expect(full.status).toBe(201);

      const refunded = {
        id: 'evt_refund_first',
        type: 'refunded',
        providerReference: full.body.providerReference as string,
        amountMinor: 1_000,
      };
      const succeededLate = {
        id: 'evt_success_after_refund',
        type: 'succeeded',
        providerReference: full.body.providerReference as string,
        amountMinor: 1_000,
      };

      expect((await postWebhook(ctx.app, refunded)).status).toBe(200);
      expect((await request(ctx.app).get(`/wallets/${user.userId}`)).body.balanceMinor).toBe(0);
      expect((await postWebhook(ctx.app, succeededLate)).status).toBe(200);
      expect((await request(ctx.app).get(`/wallets/${user.userId}`)).body.balanceMinor).toBe(0);
      expect((await postWebhook(ctx.app, refunded)).body).toEqual({ received: true, duplicate: true });
      expect((await postWebhook(ctx.app, succeededLate)).body).toEqual({ received: true, duplicate: true });
      expect((await request(ctx.app).get(`/wallets/${user.userId}`)).body.balanceMinor).toBe(0);

      const partialTopup = await request(ctx.app)
        .post('/topups')
        .send({ userId: user.userId, amountMinor: 1_000, currency: 'NGN' });
      const partialRefund = {
        id: 'evt_partial_first',
        type: 'partially_refunded',
        providerReference: partialTopup.body.providerReference as string,
        amountMinor: 400,
      };
      const partialSuccess = {
        id: 'evt_partial_success',
        type: 'succeeded',
        providerReference: partialTopup.body.providerReference as string,
        amountMinor: 1_000,
      };

      expect((await postWebhook(ctx.app, partialRefund)).status).toBe(200);
      expect((await request(ctx.app).get(`/wallets/${user.userId}`)).body.balanceMinor).toBe(0);
      expect((await postWebhook(ctx.app, partialSuccess)).status).toBe(200);
      expect((await request(ctx.app).get(`/wallets/${user.userId}`)).body.balanceMinor).toBe(600);
      await postWebhook(ctx.app, partialRefund);
      await postWebhook(ctx.app, partialSuccess);
      expect((await request(ctx.app).get(`/wallets/${user.userId}`)).body.balanceMinor).toBe(600);

      const credits = await ctx.db('ledger_entries').where({ kind: 'topup' });
      expect(credits).toHaveLength(1);
      expect(credits[0].amount_minor).toBe(600);
    } finally {
      await ctx.close();
    }
  });

  it('rejects a webhook with a bad signature', async () => {
    const ctx = await setup();
    try {
      const user = await createUser({ name: 'Payer', currency: 'USD', openingMinor: 500 });
      const topup = await request(ctx.app)
        .post('/topups')
        .send({ userId: user.userId, amountMinor: 500, currency: 'USD' });
      const event = {
        id: 'evt_bad_sig',
        type: 'succeeded',
        providerReference: topup.body.providerReference as string,
        amountMinor: 500,
      };
      const raw = JSON.stringify(event);
      const forged = sign(raw).replace(/^./, (character) => (character === 'a' ? 'b' : 'a'));

      const response = await postWebhook(ctx.app, event, forged);
      expect(response.status).toBe(401);
      expect(response.body.error.code).toBe('INVALID_SIGNATURE');
      expect(await ctx.db('webhook_events')).toHaveLength(0);
      expect(await ctx.db('ledger_entries').where({ kind: 'topup' })).toHaveLength(0);
      const wallet = await request(ctx.app).get(`/wallets/${user.userId}`);
      expect(wallet.body.balanceMinor).toBe(500);
    } finally {
      await ctx.close();
    }
  });

  it('debits a refund after the money was spent and then blocks transfers', async () => {
    const ctx = await setup();
    try {
      const spender = await createUser({ name: 'Spender', currency: 'NGN' });
      const recipient = await createUser({ name: 'Recipient', currency: 'NGN' });
      const topup = await request(ctx.app)
        .post('/topups')
        .send({ userId: spender.userId, amountMinor: 1_000, currency: 'NGN' });
      const succeeded = await postWebhook(ctx.app, {
        id: 'evt_spend_success',
        type: 'succeeded',
        providerReference: topup.body.providerReference as string,
        amountMinor: 1_000,
      });
      expect(succeeded.status).toBe(200);

      const transfer = await request(ctx.app).post('/transfers').set('Idempotency-Key', 'spend-all').send({
        fromUserId: spender.userId,
        toUserId: recipient.userId,
        amountMinor: 1_000,
        currency: 'NGN',
      });
      expect(transfer.status).toBe(201);

      const refund = await postWebhook(ctx.app, {
        id: 'evt_spend_refund',
        type: 'partially_refunded',
        providerReference: topup.body.providerReference as string,
        amountMinor: 400,
      });
      expect(refund.status).toBe(200);
      expect((await request(ctx.app).get(`/wallets/${spender.userId}`)).body.balanceMinor).toBe(-400);
      expect((await request(ctx.app).get(`/wallets/${recipient.userId}`)).body.balanceMinor).toBe(1_000);

      const blocked = await request(ctx.app).post('/transfers').set('Idempotency-Key', 'spend-more').send({
        fromUserId: spender.userId,
        toUserId: recipient.userId,
        amountMinor: 1,
        currency: 'NGN',
      });
      expect(blocked.status).toBe(422);
      expect(blocked.body.error.code).toBe('INSUFFICIENT_FUNDS');
    } finally {
      await ctx.close();
    }
  });
});

describe('reconciliation', () => {
  it('lists payments missing on either side and amount mismatches', async () => {
    const ctx = await setup();
    try {
      const user = await createUser({ name: 'Payer', currency: 'NGN' });
      const amounts = [1_000, 2_000, 3_000];
      const references: string[] = [];
      for (const amountMinor of amounts) {
        const topup = await request(ctx.app)
          .post('/topups')
          .send({ userId: user.userId, amountMinor, currency: 'NGN' });
        expect(topup.status).toBe(201);
        references.push(topup.body.providerReference as string);
        const webhook = await postWebhook(ctx.app, {
          id: `evt_${amountMinor}`,
          type: 'succeeded',
          providerReference: topup.body.providerReference as string,
          amountMinor,
        });
        expect(webhook.status).toBe(200);
      }

      const date = new Date().toISOString().slice(0, 10);
      const report = {
        date,
        payments: [
          { providerReference: references[0], amountMinor: 1_000, currency: 'NGN' },
          { providerReference: references[1], amountMinor: 2_500, currency: 'NGN' },
          { providerReference: 'prv_only_provider', amountMinor: 700, currency: 'NGN' },
        ],
      };
      const reportPath = path.join(ctx.directory, 'provider-report.json');
      writeFileSync(reportPath, JSON.stringify(report));

      const response = await request(ctx.app).post('/reconciliation').send({ date, reportPath });
      expect(response.status).toBe(200);
      expect(response.body.missingOnOurSide).toEqual([
        { providerReference: 'prv_only_provider', amountMinor: 700, currency: 'NGN' },
      ]);
      expect(response.body.missingOnProvider).toEqual([
        { providerReference: references[2], amountMinor: 3_000, currency: 'NGN' },
      ]);
      expect(response.body.amountMismatches).toEqual([
        {
          providerReference: references[1],
          ourAmountMinor: 2_000,
          providerAmountMinor: 2_500,
          ourCurrency: 'NGN',
          providerCurrency: 'NGN',
        },
      ]);
    } finally {
      await ctx.close();
    }
  });

  it('treats a different currency on the same reference as a mismatch', async () => {
    const ctx = await setup();
    try {
      const user = await createUser({ name: 'Payer', currency: 'NGN' });
      const topup = await request(ctx.app)
        .post('/topups')
        .send({ userId: user.userId, amountMinor: 800, currency: 'NGN' });
      await postWebhook(ctx.app, {
        id: 'evt_currency_gap',
        type: 'succeeded',
        providerReference: topup.body.providerReference as string,
        amountMinor: 800,
      });

      const date = new Date().toISOString().slice(0, 10);
      const reportPath = path.join(ctx.directory, 'currency-report.json');
      writeFileSync(
        reportPath,
        JSON.stringify({
          date,
          payments: [{ providerReference: topup.body.providerReference, amountMinor: 800, currency: 'USD' }],
        }),
      );

      const response = await request(ctx.app).post('/reconciliation').send({ date, reportPath });
      expect(response.status).toBe(200);
      expect(response.body.amountMismatches).toEqual([
        {
          providerReference: topup.body.providerReference,
          ourAmountMinor: 800,
          providerAmountMinor: 800,
          ourCurrency: 'NGN',
          providerCurrency: 'USD',
        },
      ]);
      expect(response.body.missingOnOurSide).toEqual([]);
      expect(response.body.missingOnProvider).toEqual([]);
    } finally {
      await ctx.close();
    }
  });

  it('rejects a report that is missing, unreadable, or for another day', async () => {
    const ctx = await setup();
    try {
      const date = '2026-12-09';
      const missing = await request(ctx.app)
        .post('/reconciliation')
        .send({ date, reportPath: path.join(ctx.directory, 'missing.json') });
      expect(missing.status).toBe(422);
      expect(missing.body.error.code).toBe('INVALID_REPORT');

      const brokenPath = path.join(ctx.directory, 'broken.json');
      writeFileSync(brokenPath, '{');
      const broken = await request(ctx.app).post('/reconciliation').send({ date, reportPath: brokenPath });
      expect(broken.status).toBe(422);
      expect(broken.body.error.code).toBe('INVALID_REPORT');

      const otherDay = path.join(ctx.directory, 'other-day.json');
      writeFileSync(otherDay, JSON.stringify({ date: '2026-12-08', payments: [] }));
      const mismatch = await request(ctx.app).post('/reconciliation').send({ date, reportPath: otherDay });
      expect(mismatch.status).toBe(422);
      expect(mismatch.body.error.code).toBe('INVALID_REPORT');
    } finally {
      await ctx.close();
    }
  });
});

describe('wallet rules', () => {
  it('treats a reordered body as the same idempotent request', async () => {
    const ctx = await setup();
    try {
      const sender = await createUser({ name: 'Sender', currency: 'NGN', openingMinor: 1_000 });
      const recipient = await createUser({ name: 'Recipient', currency: 'NGN' });
      const body = {
        fromUserId: sender.userId,
        toUserId: recipient.userId,
        amountMinor: 100,
        currency: 'NGN',
      };
      const reordered = {
        currency: 'NGN',
        amountMinor: 100,
        toUserId: recipient.userId,
        fromUserId: sender.userId,
      };

      const first = await request(ctx.app).post('/transfers').set('Idempotency-Key', 'order').send(body);
      const second = await request(ctx.app).post('/transfers').set('Idempotency-Key', 'order').send(reordered);

      expect(first.status).toBe(201);
      expect(second.status).toBe(201);
      expect(second.body).toEqual(first.body);
      expect(await ctx.db('ledger_entries').where({ kind: 'transfer' })).toHaveLength(1);
    } finally {
      await ctx.close();
    }
  });

  it('replays a stored insufficient-funds response without posting again', async () => {
    const ctx = await setup();
    try {
      const sender = await createUser({ name: 'Sender', currency: 'NGN', openingMinor: 1_000 });
      const recipient = await createUser({ name: 'Recipient', currency: 'NGN' });
      const body = {
        fromUserId: sender.userId,
        toUserId: recipient.userId,
        amountMinor: 5_000,
        currency: 'NGN',
      };

      const first = await request(ctx.app).post('/transfers').set('Idempotency-Key', 'too-much').send(body);
      const second = await request(ctx.app).post('/transfers').set('Idempotency-Key', 'too-much').send(body);

      expect(first.status).toBe(422);
      expect(first.body.error.code).toBe('INSUFFICIENT_FUNDS');
      expect(second.status).toBe(first.status);
      expect(second.body).toEqual(first.body);
      expect(await ctx.db('ledger_entries').where({ kind: 'transfer' })).toHaveLength(0);
      expect((await request(ctx.app).get(`/wallets/${sender.userId}`)).body.balanceMinor).toBe(1_000);
    } finally {
      await ctx.close();
    }
  });

  it('rejects transfers that would break the wallet rules', async () => {
    const ctx = await setup();
    try {
      const sender = await createUser({ name: 'Sender', currency: 'NGN', openingMinor: 1_000 });
      const recipient = await createUser({ name: 'Recipient', currency: 'NGN' });
      const dollar = await createUser({ name: 'Dollar', currency: 'USD', openingMinor: 500 });
      const base = {
        fromUserId: sender.userId,
        toUserId: recipient.userId,
        amountMinor: 100,
        currency: 'NGN',
      };

      const missingKey = await request(ctx.app).post('/transfers').send(base);
      expect(missingKey.status).toBe(422);
      expect(missingKey.body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');

      const longKey = 'k'.repeat(201);
      const tooLong = await request(ctx.app).post('/transfers').set('Idempotency-Key', longKey).send(base);
      expect(tooLong.status).toBe(422);
      expect(tooLong.body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');

      const self = await request(ctx.app)
        .post('/transfers')
        .set('Idempotency-Key', 'self')
        .send({ ...base, toUserId: sender.userId });
      expect(self.status).toBe(422);
      expect(self.body.error.code).toBe('SELF_TRANSFER');

      const currency = await request(ctx.app)
        .post('/transfers')
        .set('Idempotency-Key', 'cross')
        .send({ ...base, toUserId: dollar.userId, currency: 'USD' });
      expect(currency.status).toBe(422);
      expect(currency.body.error.code).toBe('CURRENCY_MISMATCH');

      const poor = await request(ctx.app)
        .post('/transfers')
        .set('Idempotency-Key', 'poor')
        .send({ ...base, amountMinor: 1_001 });
      expect(poor.status).toBe(422);
      expect(poor.body.error.code).toBe('INSUFFICIENT_FUNDS');

      const unknown = await request(ctx.app)
        .post('/transfers')
        .set('Idempotency-Key', 'unknown')
        .send({ ...base, toUserId: 999_999 });
      expect(unknown.status).toBe(404);
      expect(unknown.body.error.code).toBe('WALLET_NOT_FOUND');

      const fraction = await request(ctx.app)
        .post('/transfers')
        .set('Idempotency-Key', 'fraction')
        .send({ ...base, amountMinor: 1.5 });
      expect(fraction.status).toBe(422);
      expect(fraction.body.error.code).toBe('INVALID_AMOUNT');

      const euro = await request(ctx.app)
        .post('/transfers')
        .set('Idempotency-Key', 'euro')
        .send({ ...base, currency: 'EUR' });
      expect(euro.status).toBe(422);
      expect(euro.body.error.code).toBe('INVALID_CURRENCY');

      expect((await request(ctx.app).get(`/wallets/${sender.userId}`)).body.balanceMinor).toBe(1_000);
      expect((await request(ctx.app).get(`/wallets/${dollar.userId}`)).body.balanceMinor).toBe(500);
      expect(await ctx.db('ledger_entries').where({ kind: 'transfer' })).toHaveLength(0);

      const missingWallet = await request(ctx.app).get('/wallets/999999');
      expect(missingWallet.status).toBe(404);
      expect(missingWallet.body.error.code).toBe('WALLET_NOT_FOUND');

      const badRoute = await request(ctx.app).get('/wallets/nope');
      expect(badRoute.status).toBe(422);
      expect(badRoute.body.error.code).toBe('VALIDATION_ERROR');
    } finally {
      await ctx.close();
    }
  });
});

describe('webhook checks', () => {
  it('accepts a sha256 signature of the raw body and ignores a second success', async () => {
    const ctx = await setup();
    try {
      const user = await createUser({ name: 'Payer', currency: 'NGN' });
      const topup = await request(ctx.app)
        .post('/topups')
        .send({ userId: user.userId, amountMinor: 500, currency: 'NGN' });
      const reference = topup.body.providerReference as string;
      const raw = `{ "id": "evt_raw", "type": "succeeded", "providerReference": "${reference}", "amountMinor": 500 }`;

      const accepted = await request(ctx.app)
        .post('/webhooks/provider')
        .set('Content-Type', 'application/json')
        .set('X-Provider-Signature', `sha256=${sign(raw)}`)
        .send(raw);
      expect(accepted.status).toBe(200);
      expect(accepted.body).toEqual({ received: true });
      expect((await request(ctx.app).get(`/wallets/${user.userId}`)).body.balanceMinor).toBe(500);

      const again = await postWebhook(ctx.app, {
        id: 'evt_raw_again',
        type: 'succeeded',
        providerReference: reference,
        amountMinor: 500,
      });
      expect(again.status).toBe(200);
      expect(again.body).toEqual({ received: true });
      expect((await request(ctx.app).get(`/wallets/${user.userId}`)).body.balanceMinor).toBe(500);
      expect(await ctx.db('ledger_entries').where({ kind: 'topup' })).toHaveLength(1);
    } finally {
      await ctx.close();
    }
  });

  it('rejects a missing or truncated signature before it writes anything', async () => {
    const ctx = await setup();
    try {
      const user = await createUser({ name: 'Payer', currency: 'USD' });
      const topup = await request(ctx.app)
        .post('/topups')
        .send({ userId: user.userId, amountMinor: 500, currency: 'USD' });
      const event = {
        id: 'evt_unsigned',
        type: 'succeeded',
        providerReference: topup.body.providerReference as string,
        amountMinor: 500,
      };
      const raw = JSON.stringify(event);

      const missing = await request(ctx.app)
        .post('/webhooks/provider')
        .set('Content-Type', 'application/json')
        .send(raw);
      expect(missing.status).toBe(401);
      expect(missing.body.error.code).toBe('INVALID_SIGNATURE');

      const truncated = await postWebhook(ctx.app, event, 'abc');
      expect(truncated.status).toBe(401);
      expect(truncated.body.error.code).toBe('INVALID_SIGNATURE');
      expect(await ctx.db('webhook_events')).toHaveLength(0);
      expect((await request(ctx.app).get(`/wallets/${user.userId}`)).body.balanceMinor).toBe(0);
    } finally {
      await ctx.close();
    }
  });

  it('rejects an unknown top-up and a succeeded amount that does not match', async () => {
    const ctx = await setup();
    try {
      const user = await createUser({ name: 'Payer', currency: 'NGN' });
      const topup = await request(ctx.app)
        .post('/topups')
        .send({ userId: user.userId, amountMinor: 1_000, currency: 'NGN' });

      const unknown = await postWebhook(ctx.app, {
        id: 'evt_unknown',
        type: 'succeeded',
        providerReference: 'prv_missing',
        amountMinor: 1_000,
      });
      expect(unknown.status).toBe(404);
      expect(unknown.body.error.code).toBe('UNKNOWN_TOPUP');

      const mismatch = await postWebhook(ctx.app, {
        id: 'evt_mismatch',
        type: 'succeeded',
        providerReference: topup.body.providerReference as string,
        amountMinor: 999,
      });
      expect(mismatch.status).toBe(422);
      expect(mismatch.body.error.code).toBe('AMOUNT_MISMATCH');
      expect((await request(ctx.app).get(`/wallets/${user.userId}`)).body.balanceMinor).toBe(0);
      expect(await ctx.db('ledger_entries').where({ kind: 'topup' })).toHaveLength(0);
    } finally {
      await ctx.close();
    }
  });

  it('returns money the user still holds, and stops once refunds would pass the top-up', async () => {
    const ctx = await setup();
    try {
      const user = await createUser({ name: 'Payer', currency: 'NGN' });
      const topup = await request(ctx.app)
        .post('/topups')
        .send({ userId: user.userId, amountMinor: 1_000, currency: 'NGN' });
      const reference = topup.body.providerReference as string;
      await postWebhook(ctx.app, {
        id: 'evt_hold_success',
        type: 'succeeded',
        providerReference: reference,
        amountMinor: 1_000,
      });

      const partial = await postWebhook(ctx.app, {
        id: 'evt_hold_partial',
        type: 'partially_refunded',
        providerReference: reference,
        amountMinor: 600,
      });
      expect(partial.status).toBe(200);
      expect((await request(ctx.app).get(`/wallets/${user.userId}`)).body.balanceMinor).toBe(400);

      const tooMuch = await postWebhook(ctx.app, {
        id: 'evt_hold_again',
        type: 'partially_refunded',
        providerReference: reference,
        amountMinor: 600,
      });
      expect(tooMuch.status).toBe(422);
      expect(tooMuch.body.error.code).toBe('REFUND_EXCEEDS_PAYMENT');
      expect((await request(ctx.app).get(`/wallets/${user.userId}`)).body.balanceMinor).toBe(400);

      const wrongCurrency = await request(ctx.app)
        .post('/topups')
        .send({ userId: user.userId, amountMinor: 100, currency: 'USD' });
      expect(wrongCurrency.status).toBe(422);
      expect(wrongCurrency.body.error.code).toBe('CURRENCY_MISMATCH');
    } finally {
      await ctx.close();
    }
  });
});

describe('request parsing', () => {
  it('rejects unknown routes and a transfer body that is not JSON', async () => {
    const ctx = await setup();
    try {
      const missing = await request(ctx.app).get('/missing');
      expect(missing.status).toBe(404);
      expect(missing.body.error.code).toBe('NOT_FOUND');

      const broken = await request(ctx.app)
        .post('/transfers')
        .set('Content-Type', 'application/json')
        .set('Idempotency-Key', 'broken')
        .send('{');
      expect(broken.status).toBe(422);
      expect(broken.body.error.code).toBe('VALIDATION_ERROR');
    } finally {
      await ctx.close();
    }
  });
});
