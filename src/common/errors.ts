import { NextFunction, Request, Response } from 'express';
import { ZodError } from 'zod';

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown> | unknown
) {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

function getErrorLogDetails(err: unknown): Record<string, string | number> {
  const details: Record<string, string | number> = {};
  const fields = ['name', 'message', 'code', 'statusCode'] as const;
  const addFields = (target: Record<string, unknown>, prefix = '') => {
    for (const field of fields) {
      const value = target[field];
      if (typeof value === 'string' || typeof value === 'number') {
        details[`${prefix}${field}`] = value;
      }
    }
  };

  if (err instanceof Error) {
    addFields({ name: err.name, message: err.message });
  } else if (err && typeof err === 'object') {
    const errorRecord = err as Record<string, unknown>;
    addFields(errorRecord);
    if (errorRecord.error && typeof errorRecord.error === 'object') {
      const providerError = errorRecord.error as Record<string, unknown>;
      for (const field of ['code', 'description', 'field', 'source', 'step', 'reason']) {
        const value = providerError[field];
        if (typeof value === 'string' || typeof value === 'number') {
          details[`provider.${field}`] = value;
        }
      }
    }
  }

  return details;
}

export function errorHandlerMiddleware(err: unknown, _req: Request, res: Response, _next: NextFunction) {
  if (err instanceof AppError) {
    res.status(err.statusCode).json({
      success: false,
      error: {
        code: err.code,
        message: err.message,
        details: err.details,
      },
    });
    return;
  }

  if (err instanceof ZodError) {
    res.status(400).json({
      success: false,
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Invalid request parameters.',
        details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      },
    });
    return;
  }

  const errObj = err as { code?: string; name?: string; message?: string };
  if (errObj?.code === 'P2002') {
    res.status(409).json({
      success: false,
      error: {
        code: 'CONFLICT',
        message: 'A conflicting record already exists.',
      },
    });
    return;
  }

  if (errObj?.name === 'PrismaClientInitializationError' || errObj?.code === 'P1001') {
    res.status(503).json({
      success: false,
      error: {
        code: 'DATABASE_UNAVAILABLE',
        message: 'PostgreSQL database is not connected yet. Configure DATABASE_URL in .env or enable local preview mode.',
      },
    });
    return;
  }

  // Keep client responses generic; log only allowlisted diagnostic fields, never full provider payloads.
  console.error('[API_ERROR]', JSON.stringify(getErrorLogDetails(err)));
  res.status(500).json({
    success: false,
    error: {
      code: 'INTERNAL_SERVER_ERROR',
      message: 'An unexpected server error occurred. Please try again.',
    },
  });
}
