import type { NextFunction, Request, Response } from 'express';
import type { Knex } from 'knex';
import {
  HttpError,
  requireCurrency,
  requireObject,
  requirePositiveAmount,
  requireRouteId,
  requireUserId,
} from '../errors';
import { transferFunds, walletView, withIdempotency } from '../models/Wallet';

export class WalletController {
  show = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const userId = requireRouteId(req.params.userId, 'userId');
      res.json(await walletView(userId));
    } catch (error) {
      next(error);
    }
  };

  createTransfer = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const key = readIdempotencyKey(req);
      const result = await withIdempotency(key, req.body, (complete) =>
        this.executeTransfer(req.body, key, complete),
      );
      res.status(result.status).json(result.body);
    } catch (error) {
      next(error);
    }
  };

  private async executeTransfer(
    body: unknown,
    key: string,
    complete: (trx: Knex.Transaction, result: { status: number; body: unknown }) => Promise<void>,
  ): Promise<{ status: number; body: unknown }> {
    const payload = requireObject(body);
    const fromUserId = requireUserId(payload.fromUserId, 'fromUserId');
    const toUserId = requireUserId(payload.toUserId, 'toUserId');
    const amountMinor = requirePositiveAmount(payload.amountMinor, 'amountMinor');
    const currency = requireCurrency(payload.currency);
    const transfer = await transferFunds(
      { fromUserId, toUserId, amountMinor, currency, reference: key },
      async (trx, result) => {
        await complete(trx, { status: 201, body: result });
      },
    );
    return { status: 201, body: transfer };
  }
}

function readIdempotencyKey(req: Request): string {
  const key = req.get('Idempotency-Key')?.trim();
  if (!key) {
    throw new HttpError(422, 'IDEMPOTENCY_KEY_REQUIRED', 'Send an Idempotency-Key header.');
  }
  if (key.length > 200) {
    throw new HttpError(422, 'IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key must be 200 characters or fewer.');
  }
  return key;
}
