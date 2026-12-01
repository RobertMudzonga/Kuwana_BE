import { Request, Response, NextFunction } from 'express';
import { AuditAction, Prisma } from '@prisma/client';
import prisma from '../lib/prisma';
import { logger } from '../lib/logger';

interface AuditOptions {
  action: AuditAction;
  targetType?: string;
  /** If provided, reads target ID from this param name (e.g. 'id') */
  targetIdParam?: string;
  /** Static target ID override */
  targetId?: string;
}

const SECRET = /pass|pin|otp|token|secret|code|hash/i;

/** A small copy of the request body for "what changed", without secrets or long values */
function snapshot(body: unknown): Prisma.InputJsonValue | undefined {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(body as Record<string, unknown>).slice(0, 30)) {
    if (SECRET.test(k)) out[k] = '•••';
    else if (v === null || ['string', 'number', 'boolean'].includes(typeof v)) out[k] = typeof v === 'string' ? v.slice(0, 200) : v;
    else out[k] = Array.isArray(v) ? `[${v.length} items]` : '{…}';
  }
  return out as Prisma.InputJsonValue;
}

/** Write one audit entry for this request (never throws) */
export function writeAudit(req: Request, res: Response, options: AuditOptions): void {
  const targetId = options.targetId ?? (options.targetIdParam ? req.params[options.targetIdParam] : undefined) ?? req.params?.id;
  const reason = res.locals.auditReason ?? (typeof req.body?.reason === 'string' ? req.body.reason : undefined);
  prisma.auditLog
    .create({
      data: {
        actorId: req.user?.sub ?? null,
        action: options.action,
        targetType: options.targetType ?? null,
        targetId: targetId ?? null,
        metadata: { method: req.method, path: req.originalUrl.split('?')[0], ...(reason ? { reason } : {}), ...(snapshot(req.body) ? { changes: snapshot(req.body) } : {}) },
        ipAddress: (req.headers['x-forwarded-for'] as string) ?? req.ip ?? null,
        userAgent: req.headers['user-agent'] ?? null,
      },
    })
    .catch((err: unknown) => {
      logger.warn('Failed to write audit log', { err, action: options.action });
    });
}

/**
 * Middleware factory that writes an audit log after the response is sent.
 * Safe — logging failures never break the request.
 */
export function auditLog(options: AuditOptions) {
  return (req: Request, res: Response, next: NextFunction): void => {
    res.locals.audited = true;
    res.on('finish', () => {
      // Only log on successful state-changing responses
      if (res.statusCode >= 200 && res.statusCode < 300) writeAudit(req, res, options);
    });
    next();
  };
}
