import { Router, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { accountService } from '../account/account.service';
import { successResponse } from '../../lib/response';
import { usersController } from './users.controller';
import { authenticate } from '../../middleware/auth.middleware';
import { requireAdmin } from '../../middleware/rbac.middleware';
import { validate } from '../../middleware/validate.middleware';
import { updateProfileSchema } from './users.schema';

const router = Router();

// All user routes require authentication
router.use(authenticate);

/** GET /users/me */
router.get('/me', usersController.getMe.bind(usersController));

/** PUT /users/me */
router.put('/me', validate(updateProfileSchema), usersController.updateMe.bind(usersController));

const deleteLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 10, standardHeaders: true, legacyHeaders: false,
  message: { success: false, message: 'Too many attempts. Try again in 15 minutes.' } });

/** GET /users/me/deletion — can this account be deleted now, and if not, what to settle first */
router.get('/me/deletion', async (req: Request, res: Response) => {
  successResponse(res, await accountService.check(req.user!.sub));
});

/** DELETE /users/me — erase personal data and close the account (password required) */
router.delete('/me', deleteLimiter, validate(z.object({ password: z.string().min(1, 'Enter your password') })), async (req: Request, res: Response) => {
  await accountService.deleteAccount(req.user!.sub, req.body.password);
  successResponse(res, null, 'Your account has been deleted');
});

/** GET /users/:id — Admin only */
router.get('/:id', requireAdmin, usersController.getUser.bind(usersController));

/** GET /users — Admin only (list all users with pagination) */
router.get('/', requireAdmin, usersController.listUsers.bind(usersController));

export default router;
