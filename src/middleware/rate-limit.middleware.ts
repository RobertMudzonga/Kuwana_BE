import rateLimit from 'express-rate-limit';
import { Request } from 'express';
import { env } from '../config/env';

/**
 * For endpoints that check a short code or PIN (phone verification, COD confirmation, handover PINs).
 * Counted per signed-in user, falling back to IP, on top of each record's own attempt counter.
 */
export const codeCheckLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: Request) => req.user?.sub ?? req.ip ?? 'unknown',
  skip: () => env.NODE_ENV === 'test',
  message: { success: false, message: 'Too many code attempts. Try again in 15 minutes.' },
});
