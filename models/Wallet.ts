import { createHash } from 'node:crypto';
import type { Knex } from 'knex';
import { db } from '../config/database';
import { HttpError } from '../errors';
import { logError } from '../config/log';
import {
  asMinor,
  insertedId,
  isUniqueViolation,
  now,
  type AccountRow,
  type CompleteIdempotency,
  type Currency,
  type IdempotentResult,
  type LedgerKind,
  type LedgerRow,
  type Query,
  type TransferResult,
} from './shared';

const IDEMPOTENCY_WAIT_MS = 10_000;
const IDEMPOTENCY_POLL_MS = 20;

export async function providerAccount(db: Query, currency: Currency): Promise<AccountRow> {
  const account = (await db('accounts').where({ kind: 'provider_cash', currency }).first()) as
    | AccountRow
    | undefined;
  if (!account) {
    throw new HttpError(500, 'INTERNAL', `No provider cash account is configured for ${currency}.`);
  }
  return account;
}

export async function balanceOf(db: Query, accountId: number): Promise<number> {
  const row = (await db('ledger_entries')
    .where((builder) => {
      builder.where('credit_account_id', accountId).orWhere('debit_account_id', accountId);
    })
    .select(
      db.raw(
        `coalesce(sum(case when credit_account_id = ? then amount_minor else 0 end), 0)
         - coalesce(sum(case when debit_account_id = ? then amount_minor else 0 end), 0) as balance`,
        [accountId, accountId],
      ),
    )
    .first()) as { balance: unknown } | undefined;
  return asMinor(row?.balance ?? 0, 'Wallet balance');
}

export async function lockAccounts(trx: Knex.Transaction, ids: number[]): Promise<void> {
  const sorted = [...new Set(ids)].sort((left, right) => left - right);
  const updated = await trx('accounts')
    .whereIn('id', sorted)
    .update({ version: trx.raw('version + 1') });
  if (updated !== sorted.length) {
    throw new HttpError(404, 'WALLET_NOT_FOUND', 'Could not lock every account for this movement.');
  }
}

export async function postEntry(
  trx: Knex.Transaction,
  input: {
    debitAccountId: number;
    creditAccountId: number;
    amountMinor: number;
    currency: Currency;
    kind: LedgerKind;
    reference: string;
  },
): Promise<number> {
  if (input.debitAccountId === input.creditAccountId) {
    throw new HttpError(422, 'SELF_TRANSFER', 'A ledger entry cannot debit and credit the same account.');
  }
  if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0) {
    throw new HttpError(422, 'INVALID_AMOUNT', 'Ledger amounts must be positive minor units.');
  }

  const accounts = (await trx('accounts').whereIn('id', [
    input.debitAccountId,
    input.creditAccountId,
  ])) as AccountRow[];
  const debit = accounts.find((account) => account.id === input.debitAccountId);
  const credit = accounts.find((account) => account.id === input.creditAccountId);
  if (!debit || !credit) {
    throw new HttpError(404, 'WALLET_NOT_FOUND', 'One of the ledger accounts does not exist.');
  }
  if (debit.currency !== input.currency || credit.currency !== input.currency) {
    throw new HttpError(422, 'CURRENCY_MISMATCH', 'Both accounts must use the same currency as the movement.');
  }

  const inserted = await trx('ledger_entries').insert({
    debit_account_id: input.debitAccountId,
    credit_account_id: input.creditAccountId,
    amount_minor: input.amountMinor,
    currency: input.currency,
    kind: input.kind,
    reference: input.reference,
    created_at: now(),
  });
  return insertedId(inserted);
}

export async function createUser(
  input: { name: string; currency: Currency; openingMinor?: number },
): Promise<{ userId: number; accountId: number }> {
  const name = input.name.trim();
  if (!name) {
    throw new HttpError(422, 'VALIDATION_ERROR', 'A user needs a name.');
  }
  const openingMinor = input.openingMinor ?? 0;
  if (!Number.isSafeInteger(openingMinor) || openingMinor < 0) {
    throw new HttpError(422, 'INVALID_AMOUNT', 'openingMinor must be a non-negative integer.');
  }

  return db.transaction(async (trx) => {
    const userId = insertedId(await trx('users').insert({ name, created_at: now() }));
    const accountId = insertedId(
      await trx('accounts').insert({
        user_id: userId,
        currency: input.currency,
        kind: 'wallet',
        version: 0,
        created_at: now(),
      }),
    );
    if (openingMinor > 0) {
      const cash = await providerAccount(trx, input.currency);
      await postEntry(trx, {
        debitAccountId: cash.id,
        creditAccountId: accountId,
        amountMinor: openingMinor,
        currency: input.currency,
        kind: 'opening',
        reference: `opening:${userId}`,
      });
    }
    return { userId, accountId };
  });
}

export async function walletView(
  userId: number,
): Promise<{ userId: number; currency: Currency; balanceMinor: number }> {
  const wallet = (await db('accounts').where({ user_id: userId, kind: 'wallet' }).first()) as
    | AccountRow
    | undefined;
  if (!wallet) {
    throw new HttpError(404, 'WALLET_NOT_FOUND', 'That user does not have a wallet.');
  }
  return {
    userId,
    currency: wallet.currency,
    balanceMinor: await balanceOf(db, wallet.id),
  };
}

async function transferResultFromRow(
  row: LedgerRow,
  input: { fromUserId: number; toUserId: number; currency: Currency },
): Promise<TransferResult> {
  return {
    id: asMinor(row.id, 'Ledger id'),
    fromUserId: input.fromUserId,
    toUserId: input.toUserId,
    amountMinor: asMinor(row.amount_minor, 'Ledger amount'),
    currency: input.currency,
  };
}

async function writeTransfer(
  trx: Knex.Transaction,
  input: {
    fromUserId: number;
    toUserId: number;
    amountMinor: number;
    currency: Currency;
    reference: string;
  },
): Promise<TransferResult> {
  if (input.fromUserId === input.toUserId) {
    throw new HttpError(422, 'SELF_TRANSFER', 'A wallet cannot transfer to itself.');
  }

  const existing = (await trx('ledger_entries')
    .where({ kind: 'transfer', reference: input.reference })
    .first()) as LedgerRow | undefined;
  if (existing) return transferResultFromRow(existing, input);

  const from = (await trx('accounts').where({ user_id: input.fromUserId, kind: 'wallet' }).first()) as
    | AccountRow
    | undefined;
  const to = (await trx('accounts').where({ user_id: input.toUserId, kind: 'wallet' }).first()) as
    | AccountRow
    | undefined;
  if (!from || !to) {
    throw new HttpError(404, 'WALLET_NOT_FOUND', 'Both users need a wallet before they can transfer.');
  }
  if (from.currency !== input.currency || to.currency !== input.currency) {
    throw new HttpError(
      422,
      'CURRENCY_MISMATCH',
      'Transfers are only allowed when both wallets use the requested currency.',
    );
  }

  await lockAccounts(trx, [from.id, to.id]);
  const balance = await balanceOf(trx, from.id);
  if (balance < input.amountMinor) {
    throw new HttpError(422, 'INSUFFICIENT_FUNDS', 'The sender does not have enough balance for this transfer.');
  }

  try {
    const id = await postEntry(trx, {
      debitAccountId: from.id,
      creditAccountId: to.id,
      amountMinor: input.amountMinor,
      currency: input.currency,
      kind: 'transfer',
      reference: input.reference,
    });
    return {
      id,
      fromUserId: input.fromUserId,
      toUserId: input.toUserId,
      amountMinor: input.amountMinor,
      currency: input.currency,
    };
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    const row = (await trx('ledger_entries')
      .where({ kind: 'transfer', reference: input.reference })
      .first()) as LedgerRow | undefined;
    if (!row) throw error;
    return transferResultFromRow(row, input);
  }
}

export async function transferFunds(
  input: {
    fromUserId: number;
    toUserId: number;
    amountMinor: number;
    currency: Currency;
    reference: string;
  },
  afterWrite?: (trx: Knex.Transaction, result: TransferResult) => Promise<void>,
): Promise<TransferResult> {
  return db.transaction(async (trx) => {
    const transfer = await writeTransfer(trx, input);
    if (afterWrite) await afterWrite(trx, transfer);
    return transfer;
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === 'object') {
    const source = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      sorted[key] = sortValue(source[key]);
    }
    return sorted;
  }
  return value;
}

export function hashRequest(body: unknown): string {
  return createHash('sha256').update(JSON.stringify(sortValue(body))).digest('hex');
}

async function writeIdempotentResult(db: Query, key: string, result: IdempotentResult): Promise<void> {
  await db('idempotency_keys')
    .where({ idempotency_key: key, status: 'processing' })
    .update({
      status: 'completed',
      response_status: result.status,
      response_body: JSON.stringify(result.body),
      updated_at: now(),
    });
}

async function waitForIdempotentResult(key: string, hash: string): Promise<IdempotentResult> {
  const deadline = Date.now() + IDEMPOTENCY_WAIT_MS;
  for (;;) {
    const row = (await db('idempotency_keys').where({ idempotency_key: key }).first()) as
      | {
          request_hash: string;
          status: string;
          response_status: number | null;
          response_body: string | null;
        }
      | undefined;
    if (!row) {
      throw new HttpError(409, 'IDEMPOTENCY_MISMATCH', 'This Idempotency-Key is no longer available.');
    }
    if (row.request_hash !== hash) {
      throw new HttpError(
        409,
        'IDEMPOTENCY_MISMATCH',
        'This Idempotency-Key was already used with a different request body.',
      );
    }
    if (row.status === 'completed' && row.response_body !== null && row.response_status !== null) {
      return { status: row.response_status, body: JSON.parse(row.response_body) as unknown };
    }
    if (Date.now() >= deadline) {
      throw new HttpError(
        503,
        'IDEMPOTENCY_IN_PROGRESS',
        'The original request with this Idempotency-Key is still running.',
      );
    }
    await sleep(IDEMPOTENCY_POLL_MS);
  }
}

export async function withIdempotency(
  key: string,
  requestBody: unknown,
  handler: (complete: CompleteIdempotency) => Promise<IdempotentResult>,
): Promise<IdempotentResult> {
  const hash = hashRequest(requestBody);
  let leader = false;
  try {
    await db('idempotency_keys').insert({
      idempotency_key: key,
      request_hash: hash,
      status: 'processing',
      response_status: null,
      response_body: null,
      created_at: now(),
      updated_at: now(),
    });
    leader = true;
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
  }

  if (!leader) return waitForIdempotentResult(key, hash);

  try {
    const result = await handler((trx, value) => writeIdempotentResult(trx, key, value));
    const row = (await db('idempotency_keys').where({ idempotency_key: key }).first()) as
      | { status: string }
      | undefined;
    if (row?.status === 'processing') {
      await writeIdempotentResult(db, key, result);
    }
    return result;
  } catch (error) {
    const http = error instanceof HttpError
      ? error
      : new HttpError(500, 'INTERNAL', 'Unexpected error.');
    if (!(error instanceof HttpError)) logError(error);
    try {
      await writeIdempotentResult(db, key, { status: http.status, body: http.toBody() });
    } catch (saveError) {
      logError(saveError);
    }
    throw http;
  }
}
