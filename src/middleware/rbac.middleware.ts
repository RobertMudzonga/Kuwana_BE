import { Request, Response, NextFunction } from 'express';
import { UserRole } from '@prisma/client';
import { errorResponse } from '../lib/response';
import { env } from '../config/env';
import { canWrite, reasonRule, scopeForPath } from '../lib/admin-scopes';
import { writeAudit } from './audit.middleware';

const READ = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Admin writes: check the admin's scopes, require a reason for high-impact actions,
 * and make sure every admin-area write lands in the audit log (once).
 * Returns false when it has already answered the request.
 */
function adminGate(req: Request, res: Response): boolean {
  if (READ.has(req.method) || res.locals.adminGated) return true;
  res.locals.adminGated = true;
  const path = req.originalUrl.split('?')[0].replace(`/api/${env.API_VERSION}`, '');
  const needed = scopeForPath(path);
  if (!needed) return true; // not an admin-area path (e.g. the admin's own shopping)

  if (!canWrite(req.adminScopes, needed)) {
    const what = needed === 'SUPER' ? 'Only a super admin' : `Only admins with ${needed.toLowerCase()} rights`;
    errorResponse(res, `${what} can change this. You can still view it.`, 403);
    return false;
  }

  const rule = reasonRule(req.method, path);
  const header = req.headers['x-audit-reason'];
  const given = (typeof header === 'string' ? decodeURIComponent(header) : '') || req.body?.reason || req.body?.note || '';
  const reason = typeof given === 'string' ? given.trim() : '';
  if (rule && reason.length < 5) {
    res.status(428).json({ success: false, code: 'REASON_REQUIRED', message: 'Give a reason for this change', effect: rule.effect });
    return false;
  }
  if (reason) res.locals.auditReason = reason.slice(0, 500);

  // Fallback audit entry when the route has no specific one
  res.on('finish', () => {
    if (res.statusCode >= 200 && res.statusCode < 300 && !res.locals.audited) {
      writeAudit(req, res, { action: 'ADMIN_ACTION' });
    }
  });
  return true;
}

/**
 * Role-based access control middleware.
 * Usage: requireRoles('ADMIN') or requireRoles('ADMIN', 'PROVIDER')
 */
export function requireRoles(...roles: UserRole[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.user) {
      errorResponse(res, 'Authentication required', 401);
      return;
    }
    if (!roles.includes(req.user.role as UserRole)) {
      errorResponse(res, 'Insufficient permissions', 403);
      return;
    }
    if (req.user.role === 'ADMIN' && !adminGate(req, res)) return;
    next();
  };
}

/** Shorthand guards */
export const requireAdmin = requireRoles(UserRole.ADMIN);
export const requireProvider = requireRoles(UserRole.PROVIDER, UserRole.ADMIN);
/** Anyone who can shop: sellers and hub staff buy too */
export const requireUser = requireRoles(UserRole.USER, UserRole.PROVIDER, UserRole.SELLER, UserRole.WAREHOUSE, UserRole.ADMIN);
