import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'crypto';
import { env } from '../config/env';
import { errorResponse } from '../lib/response';
import prisma from '../lib/prisma';

export interface JwtPayload {
  sub: string;       // user id
  role: string;
  email: string;
  iat?: number;
  exp?: number;
}

// Extend Express Request
declare global {
  namespace Express {
    interface Request {
      user?: JwtPayload;
      /** For role ADMIN: what they may change (empty = everything) */
      adminScopes?: string[];
    }
  }
}

/**
 * Account status, cached briefly so a suspension or deletion takes effect within seconds
 * without a database read on every request.
 */
const STATUS_TTL_MS = 30_000;
type Account = { status: string | null; scopes: string[] };
const statusCache = new Map<string, Account & { at: number }>();

async function accountStatus(userId: string): Promise<Account> {
  const hit = statusCache.get(userId);
  if (hit && Date.now() - hit.at < STATUS_TTL_MS) return hit;
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { status: true, adminScopes: true } });
  const account = { status: user?.status ?? null, scopes: user?.adminScopes ?? [] };
  if (statusCache.size > 10_000) statusCache.clear();
  statusCache.set(userId, { ...account, at: Date.now() });
  return account;
}

/** Call after changing a user's status or admin scopes so it applies to their next request */
export function forgetAccountStatus(userId: string): void {
  statusCache.delete(userId);
}

export function authenticate(req: Request, res: Response, next: NextFunction): void {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) {
    errorResponse(res, 'Authentication required', 401);
    return;
  }

  const token = authHeader.slice(7);
  let payload: JwtPayload;
  try {
    payload = jwt.verify(token, env.JWT_ACCESS_SECRET) as JwtPayload;
  } catch (err) {
    if (err instanceof jwt.TokenExpiredError) {
      errorResponse(res, 'Token expired', 401);
    } else {
      errorResponse(res, 'Invalid token', 401);
    }
    return;
  }

  // A valid token isn't enough: suspended or deleted accounts lose access straight away
  accountStatus(payload.sub)
    .then(({ status, scopes }) => {
      if (status === null || status === 'DELETED') {
        errorResponse(res, 'Account not found', 401);
      } else if (status === 'SUSPENDED') {
        errorResponse(res, 'Account has been suspended', 403);
      } else {
        req.user = payload;
        req.adminScopes = scopes;
        next();
      }
    })
    .catch(next);
}

export function optionalAuthenticate(req: Request, _res: Response, next: NextFunction): void {
  const authHeader = req.headers.authorization;
  if (authHeader?.startsWith('Bearer ')) {
    const token = authHeader.slice(7);
    try {
      req.user = jwt.verify(token, env.JWT_ACCESS_SECRET) as JwtPayload;
    } catch {
      // silently ignore — optional auth
    }
  }
  next();
}

export function generateAccessToken(payload: Omit<JwtPayload, 'iat' | 'exp'>): string {
  return jwt.sign(payload, env.JWT_ACCESS_SECRET, {
    expiresIn: env.JWT_ACCESS_EXPIRES_IN,
  } as jwt.SignOptions);
}

export function generateRefreshToken(payload: Omit<JwtPayload, 'iat' | 'exp'>): string {
  // jwtid makes every refresh token unique, even two issued in the same second
  return jwt.sign(payload, env.JWT_REFRESH_SECRET, {
    expiresIn: env.JWT_REFRESH_EXPIRES_IN,
    jwtid: randomUUID(),
  } as jwt.SignOptions);
}

export function verifyRefreshToken(token: string): JwtPayload {
  return jwt.verify(token, env.JWT_REFRESH_SECRET) as JwtPayload;
}

/**
 * Middleware that checks the user is not suspended.
 * Must be used after `authenticate`.
 */
export async function requireActiveUser(req: Request, res: Response, next: NextFunction): Promise<void> {
  if (!req.user) {
    errorResponse(res, 'Authentication required', 401);
    return;
  }
  const user = await prisma.user.findUnique({
    where: { id: req.user.sub },
    select: { status: true },
  });
  if (!user || user.status === 'SUSPENDED' || user.status === 'DELETED') {
    errorResponse(res, 'Account suspended or not found', 403);
    return;
  }
  next();
}
