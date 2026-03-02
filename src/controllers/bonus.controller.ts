import { NextFunction, Request, Response } from 'express';

import { bonusQueue } from '../queue';
import { spendBonus } from '../services/bonus.service';

type AppError = Error & { status?: number };

function createAppError(message: string, status: number): AppError {
  const error = new Error(message) as AppError;
  error.status = status;
  return error;
}

/**
 * Извлекает requestId: приоритет у Idempotency-Key header, иначе body.requestId.
 */
function getRequestId(req: Request): string | undefined {
  const headerKey = req.headers['idempotency-key'];
  if (typeof headerKey === 'string' && headerKey.trim()) {
    return headerKey.trim();
  }
  const bodyKey = req.body?.requestId;
  if (typeof bodyKey === 'string' && bodyKey.trim()) {
    return bodyKey.trim();
  }
  return undefined;
}

export async function spendUserBonus(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const requestId = getRequestId(req);
    if (!requestId) {
      throw createAppError('requestId is required (body.requestId or Idempotency-Key header)', 400);
    }

    const amount = Number(req.body?.amount);
    if (!Number.isInteger(amount) || amount <= 0) {
      throw createAppError('amount must be a positive integer', 400);
    }

    const result = await spendBonus(req.params.id, amount, requestId);

    res.json({
      success: true,
      duplicated: result.duplicated,
    });
  } catch (error) {
    next(error);
  }
}

export async function enqueueExpireAccrualsJob(
  _req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    await bonusQueue.add(
      'expireAccruals',
      { createdAt: new Date().toISOString() },
      {
        jobId: 'expire-accruals',
        attempts: 3,
        backoff: { type: 'exponential' as const, delay: 1000 },
      },
    );

    res.json({ queued: true });
  } catch (error) {
    next(error);
  }
}
