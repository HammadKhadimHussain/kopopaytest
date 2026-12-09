import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { db } from '../config/database';
import { HttpError, requireCurrency, requireObject, requirePositiveAmount } from '../errors';
import { lockAccounts, postEntry, providerAccount } from './Wallet';
import {
  asMinor,
  insertedId,
  now,
  type AccountRow,
  type Currency,
  type ProviderEvent,
  type ReconcileResult,
  type ReportedPayment,
  type TopupRow,
} from './shared';

export async function createTopup(
  input: { userId: number; amountMinor: number; currency: Currency },
): Promise<{
  id: number;
  userId: number;
  amountMinor: number;
  currency: Currency;
  status: 'pending';
  providerReference: string;
}> {
  const wallet = (await db('accounts').where({ user_id: input.userId, kind: 'wallet' }).first()) as
    | AccountRow
    | undefined;
  if (!wallet) {
    throw new HttpError(404, 'WALLET_NOT_FOUND', 'That user does not have a wallet.');
  }
  if (wallet.currency !== input.currency) {
    throw new HttpError(422, 'CURRENCY_MISMATCH', 'The top-up currency must match the wallet currency.');
  }

  const providerReference = `prv_${randomBytes(12).toString('hex')}`;
  const id = insertedId(
    await db('topups').insert({
      user_id: input.userId,
      account_id: wallet.id,
      amount_minor: input.amountMinor,
      currency: input.currency,
      provider_reference: providerReference,
      succeeded_minor: 0,
      refunded_minor: 0,
      applied_minor: 0,
      succeeded_at: null,
      created_at: now(),
    }),
  );

  return {
    id,
    userId: input.userId,
    amountMinor: input.amountMinor,
    currency: input.currency,
    status: 'pending',
    providerReference,
  };
}

function netCredit(succeededMinor: number, refundedMinor: number): number {
  if (succeededMinor <= 0) return 0;
  return succeededMinor - Math.min(refundedMinor, succeededMinor);
}

function nextTopupState(topup: TopupRow, event: ProviderEvent): {
  succeededMinor: number;
  refundedMinor: number;
  succeededAt: string | null;
} {
  if (event.type === 'succeeded') {
    if (event.amountMinor !== topup.amount_minor) {
      throw new HttpError(422, 'AMOUNT_MISMATCH', 'The succeeded amount does not match the top-up.');
    }
    return {
      succeededMinor: topup.succeeded_minor > 0 ? topup.succeeded_minor : topup.amount_minor,
      refundedMinor: topup.refunded_minor,
      succeededAt: topup.succeeded_at ?? now(),
    };
  }

  if (event.type === 'refunded') {
    if (event.amountMinor !== topup.amount_minor) {
      throw new HttpError(422, 'AMOUNT_MISMATCH', 'A refunded event must cover the full top-up amount.');
    }
    return {
      succeededMinor: topup.succeeded_minor,
      refundedMinor: topup.amount_minor,
      succeededAt: topup.succeeded_at,
    };
  }

  if (event.amountMinor <= 0 || event.amountMinor >= topup.amount_minor) {
    throw new HttpError(
      422,
      'INVALID_AMOUNT',
      'A partial refund must be greater than zero and less than the top-up.',
    );
  }
  const refundedMinor = topup.refunded_minor + event.amountMinor;
  if (refundedMinor > topup.amount_minor) {
    throw new HttpError(422, 'REFUND_EXCEEDS_PAYMENT', 'Refunds for this top-up would exceed the original amount.');
  }
  return {
    succeededMinor: topup.succeeded_minor,
    refundedMinor,
    succeededAt: topup.succeeded_at,
  };
}

export async function applyProviderEvent(
  event: ProviderEvent,
): Promise<{ duplicate: boolean }> {
  return db.transaction(async (trx) => {
    const topup = (await trx('topups').where({ provider_reference: event.providerReference }).first()) as
      | TopupRow
      | undefined;
    if (!topup) {
      throw new HttpError(404, 'UNKNOWN_TOPUP', 'No top-up matches this provider reference.');
    }

    const cash = await providerAccount(trx, topup.currency);
    await lockAccounts(trx, [topup.account_id, cash.id]);

    const seen = await trx('webhook_events').where({ id: event.id }).first();
    if (seen) return { duplicate: true };

    const fresh = (await trx('topups').where({ id: topup.id }).first()) as TopupRow;
    const next = nextTopupState(fresh, event);
    const target = netCredit(next.succeededMinor, next.refundedMinor);
    const delta = target - fresh.applied_minor;

    if (delta > 0) {
      await postEntry(trx, {
        debitAccountId: cash.id,
        creditAccountId: fresh.account_id,
        amountMinor: delta,
        currency: fresh.currency,
        kind: 'topup',
        reference: event.id,
      });
    } else if (delta < 0) {
      await postEntry(trx, {
        debitAccountId: fresh.account_id,
        creditAccountId: cash.id,
        amountMinor: -delta,
        currency: fresh.currency,
        kind: 'refund',
        reference: event.id,
      });
    }

    await trx('webhook_events').insert({
      id: event.id,
      provider_reference: event.providerReference,
      type: event.type,
      amount_minor: event.amountMinor,
      created_at: now(),
    });
    await trx('topups').where({ id: fresh.id }).update({
      succeeded_minor: next.succeededMinor,
      refunded_minor: next.refundedMinor,
      applied_minor: target,
      succeeded_at: next.succeededAt,
    });
    return { duplicate: false };
  });
}

function nextUtcDate(date: string): string {
  const [year, month, day] = date.split('-').map(Number);
  const value = new Date(Date.UTC(year, month - 1, day));
  value.setUTCDate(value.getUTCDate() + 1);
  return value.toISOString().slice(0, 10);
}

async function successfulTopups(date: string): Promise<ReportedPayment[]> {
  const rows = (await db('topups')
    .where('succeeded_minor', '>', 0)
    .andWhere('succeeded_at', '>=', `${date}T00:00:00.000Z`)
    .andWhere('succeeded_at', '<', `${nextUtcDate(date)}T00:00:00.000Z`)
    .select({
      providerReference: 'provider_reference',
      amountMinor: 'succeeded_minor',
      currency: 'currency',
    })) as Array<{ providerReference: string; amountMinor: unknown; currency: Currency }>;

  return rows.map((row) => ({
    providerReference: row.providerReference,
    amountMinor: asMinor(row.amountMinor, 'Top-up amount'),
    currency: row.currency,
  }));
}

function readReport(reportPath: string, date: string): ReportedPayment[] {
  let raw: string;
  try {
    raw = fs.readFileSync(reportPath, 'utf8');
  } catch {
    throw new HttpError(422, 'INVALID_REPORT', 'The provider report file could not be read.');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new HttpError(422, 'INVALID_REPORT', 'The provider report is not valid JSON.');
  }

  const report = requireObject(parsed);
  if (report.date !== date) {
    throw new HttpError(422, 'INVALID_REPORT', 'The report date does not match the reconciliation date.');
  }
  if (!Array.isArray(report.payments)) {
    throw new HttpError(422, 'INVALID_REPORT', 'The provider report needs a payments array.');
  }

  const payments: ReportedPayment[] = [];
  const seen = new Set<string>();
  for (const payment of report.payments) {
    const row = requireObject(payment);
    const providerReference = row.providerReference;
    if (typeof providerReference !== 'string' || providerReference.trim() === '') {
      throw new HttpError(422, 'INVALID_REPORT', 'Each payment needs a providerReference.');
    }
    if (seen.has(providerReference)) {
      throw new HttpError(422, 'INVALID_REPORT', `Duplicate provider reference ${providerReference} in the report.`);
    }
    seen.add(providerReference);
    payments.push({
      providerReference,
      amountMinor: requirePositiveAmount(row.amountMinor, 'amountMinor'),
      currency: requireCurrency(row.currency),
    });
  }
  return payments;
}

function compare(date: string, ours: ReportedPayment[], theirs: ReportedPayment[]): ReconcileResult {
  const ourMap = new Map(ours.map((payment) => [payment.providerReference, payment]));
  const theirMap = new Map(theirs.map((payment) => [payment.providerReference, payment]));
  const missingOnOurSide: ReportedPayment[] = [];
  const missingOnProvider: ReportedPayment[] = [];
  const amountMismatches: ReconcileResult['amountMismatches'] = [];

  for (const [reference, payment] of theirMap) {
    const oursPayment = ourMap.get(reference);
    if (!oursPayment) {
      missingOnOurSide.push(payment);
      continue;
    }
    if (oursPayment.amountMinor !== payment.amountMinor || oursPayment.currency !== payment.currency) {
      amountMismatches.push({
        providerReference: reference,
        ourAmountMinor: oursPayment.amountMinor,
        providerAmountMinor: payment.amountMinor,
        ourCurrency: oursPayment.currency,
        providerCurrency: payment.currency,
      });
    }
  }

  for (const [reference, payment] of ourMap) {
    if (!theirMap.has(reference)) missingOnProvider.push(payment);
  }

  const byReference = (left: { providerReference: string }, right: { providerReference: string }) =>
    left.providerReference.localeCompare(right.providerReference);

  return {
    date,
    missingOnOurSide: missingOnOurSide.sort(byReference),
    missingOnProvider: missingOnProvider.sort(byReference),
    amountMismatches: amountMismatches.sort(byReference),
  };
}

export async function reconcilePayments(date: string, reportPath: string): Promise<ReconcileResult> {
  const theirs = readReport(reportPath, date);
  const ours = await successfulTopups(date);
  return compare(date, ours, theirs);
}
