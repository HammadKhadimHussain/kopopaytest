import type { Knex } from 'knex';
import { HttpError } from '../errors';

export type Currency = 'NGN' | 'USD';
export type Query = Knex | Knex.Transaction;

export type IdempotentResult = {
  status: number;
  body: unknown;
};

export type CompleteIdempotency = (
  trx: Knex.Transaction,
  result: IdempotentResult,
) => Promise<void>;

export type TransferResult = {
  id: number;
  fromUserId: number;
  toUserId: number;
  amountMinor: number;
  currency: Currency;
};

export type ReportedPayment = {
  providerReference: string;
  amountMinor: number;
  currency: Currency;
};

export type ProviderEvent = {
  id: string;
  type: 'succeeded' | 'refunded' | 'partially_refunded';
  providerReference: string;
  amountMinor: number;
};

export type AccountRow = {
  id: number;
  user_id: number | null;
  currency: Currency;
  kind: 'wallet' | 'provider_cash';
  version: number;
};

export type TopupRow = {
  id: number;
  user_id: number;
  account_id: number;
  amount_minor: number;
  currency: Currency;
  provider_reference: string;
  succeeded_minor: number;
  refunded_minor: number;
  applied_minor: number;
  succeeded_at: string | null;
};

export type LedgerRow = {
  id: number;
  amount_minor: number;
  currency: Currency;
};

export type LedgerKind = 'opening' | 'transfer' | 'topup' | 'refund';

export type AmountMismatch = {
  providerReference: string;
  ourAmountMinor: number;
  providerAmountMinor: number;
  ourCurrency: Currency;
  providerCurrency: Currency;
};

export type ReconcileResult = {
  date: string;
  missingOnOurSide: ReportedPayment[];
  missingOnProvider: ReportedPayment[];
  amountMismatches: AmountMismatch[];
};

export function now(): string {
  return new Date().toISOString();
}

export function asMinor(value: unknown, label = 'Amount'): number {
  const amount = typeof value === 'bigint' ? Number(value) : Number(value);
  if (!Number.isSafeInteger(amount)) {
    throw new HttpError(500, 'INTERNAL', `${label} is outside the supported integer range.`);
  }
  return amount;
}

export function insertedId(result: unknown): number {
  const id = asMinor(Array.isArray(result) ? result[0] : result, 'Inserted id');
  if (id <= 0) {
    throw new HttpError(500, 'INTERNAL', 'The database did not return an inserted id.');
  }
  return id;
}

export function isUniqueViolation(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    const candidate = current as {
      code?: unknown;
      message?: unknown;
      cause?: unknown;
      original?: unknown;
    };
    if (
      candidate.code === 'SQLITE_CONSTRAINT' ||
      candidate.code === 'SQLITE_CONSTRAINT_UNIQUE' ||
      candidate.code === 'SQLITE_CONSTRAINT_PRIMARYKEY'
    ) {
      return true;
    }
    if (typeof candidate.message === 'string' && candidate.message.includes('UNIQUE constraint failed')) {
      return true;
    }
    current = candidate.cause ?? candidate.original;
  }
  return false;
}
