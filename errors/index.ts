import type { NextFunction, Request, Response } from 'express';
import { logError } from '../config/log';

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'HttpError';
  }

  toBody(): { error: { code: string; message: string } } {
    return { error: { code: this.code, message: this.message } };
  }
}

export function requireObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(422, 'VALIDATION_ERROR', 'Request body must be a JSON object.');
  }
  return value as Record<string, unknown>;
}

export function requireUserId(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new HttpError(422, 'VALIDATION_ERROR', `${field} must be a positive integer.`);
  }
  return value;
}

export function requireRouteId(value: string | string[] | undefined, field: string): number {
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) {
    throw new HttpError(422, 'VALIDATION_ERROR', `${field} must be a positive integer.`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new HttpError(422, 'VALIDATION_ERROR', `${field} must be a positive integer.`);
  }
  return parsed;
}

export function requirePositiveAmount(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new HttpError(422, 'INVALID_AMOUNT', `${field} must be a positive whole number of minor units.`);
  }
  return value;
}

export function requireCurrency(value: unknown): 'NGN' | 'USD' {
  if (value !== 'NGN' && value !== 'USD') {
    throw new HttpError(422, 'INVALID_CURRENCY', 'currency must be NGN or USD.');
  }
  return value;
}

export function requireDate(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new HttpError(422, 'VALIDATION_ERROR', 'date must be YYYY-MM-DD.');
  }
  const [year, month, day] = value.split('-').map(Number);
  const utc = new Date(Date.UTC(year, month - 1, day));
  if (
    utc.getUTCFullYear() !== year ||
    utc.getUTCMonth() !== month - 1 ||
    utc.getUTCDate() !== day
  ) {
    throw new HttpError(422, 'VALIDATION_ERROR', 'date must be a real calendar day.');
  }
  return value;
}

function isJsonParseError(error: unknown): boolean {
  if (!(error instanceof SyntaxError)) return false;
  const candidate = error as SyntaxError & { status?: number; type?: string };
  return candidate.status === 400 || candidate.type === 'entity.parse.failed';
}

export function errorHandler(error: unknown, _req: Request, res: Response, next: NextFunction): void {
  if (res.headersSent) {
    next(error);
    return;
  }
  if (error instanceof HttpError) {
    res.status(error.status).json(error.toBody());
    return;
  }
  if (isJsonParseError(error)) {
    res.status(422).json({
      error: { code: 'VALIDATION_ERROR', message: 'Request body must be valid JSON.' },
    });
    return;
  }
  logError(error);
  res.status(500).json({ error: { code: 'INTERNAL', message: 'Unexpected error.' } });
}
