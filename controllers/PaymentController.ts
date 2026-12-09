import { createHmac, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { config } from '../config/env';
import {
  HttpError,
  requireCurrency,
  requireDate,
  requireObject,
  requirePositiveAmount,
  requireUserId,
} from '../errors';
import { applyProviderEvent, createTopup, reconcilePayments } from '../models/Payment';
import type { ProviderEvent } from '../models/shared';

export class PaymentController {
  createTopup = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const payload = requireObject(req.body);
      const topup = await createTopup({
        userId: requireUserId(payload.userId, 'userId'),
        amountMinor: requirePositiveAmount(payload.amountMinor, 'amountMinor'),
        currency: requireCurrency(payload.currency),
      });
      res.status(201).json(topup);
    } catch (error) {
      next(error);
    }
  };

  webhook = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      if (!Buffer.isBuffer(req.body)) {
        throw new HttpError(422, 'INVALID_WEBHOOK', 'Expected a raw JSON body.');
      }
      if (!verifyProviderSignature(req.body, req.get('X-Provider-Signature'), config.webhookSecret)) {
        throw new HttpError(401, 'INVALID_SIGNATURE', 'The provider signature does not match the body.');
      }
      const event = parseProviderEvent(req.body);
      const result = await applyProviderEvent(event);
      res.status(200).json(result.duplicate ? { received: true, duplicate: true } : { received: true });
    } catch (error) {
      next(error);
    }
  };

  reconcile = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const payload = requireObject(req.body);
      const date = requireDate(payload.date);
      if (typeof payload.reportPath !== 'string' || payload.reportPath.trim() === '') {
        throw new HttpError(422, 'VALIDATION_ERROR', 'reportPath must be the path to the provider JSON report.');
      }
      res.json(await reconcilePayments(date, payload.reportPath));
    } catch (error) {
      next(error);
    }
  };
}

function verifyProviderSignature(raw: Buffer, header: string | undefined, secret: string): boolean {
  if (!header) return false;
  const provided = header.startsWith('sha256=') ? header.slice('sha256='.length) : header;
  if (!/^[0-9a-f]{64}$/i.test(provided)) return false;
  const expected = createHmac('sha256', secret).update(raw).digest();
  return timingSafeEqual(expected, Buffer.from(provided, 'hex'));
}

function parseProviderEvent(raw: Buffer): ProviderEvent {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8')) as unknown;
  } catch {
    throw new HttpError(422, 'INVALID_WEBHOOK', 'Webhook body is not valid JSON.');
  }
  const payload = requireObject(parsed);
  const id = payload.id;
  const providerReference = payload.providerReference;
  const type = payload.type;
  if (typeof id !== 'string' || id.trim() === '' || id.length > 200) {
    throw new HttpError(422, 'INVALID_WEBHOOK', 'Webhook id must be a non-empty string.');
  }
  if (typeof providerReference !== 'string' || providerReference.trim() === '') {
    throw new HttpError(422, 'INVALID_WEBHOOK', 'Webhook providerReference must be a non-empty string.');
  }
  if (type !== 'succeeded' && type !== 'refunded' && type !== 'partially_refunded') {
    throw new HttpError(422, 'INVALID_WEBHOOK', 'Webhook type must be succeeded, refunded, or partially_refunded.');
  }
  return {
    id: id.trim(),
    type,
    providerReference: providerReference.trim(),
    amountMinor: requirePositiveAmount(payload.amountMinor, 'amountMinor'),
  };
}
