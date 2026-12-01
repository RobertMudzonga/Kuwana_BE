import { Router, Request, Response } from 'express';
import { z } from 'zod';
import prisma from '../../lib/prisma';
import { authenticate } from '../../middleware/auth.middleware';
import { validate } from '../../middleware/validate.middleware';
import { successResponse } from '../../lib/response';

/** The signed-in user's notification inbox (every push is also stored here) */
const router = Router();
router.use(authenticate);

/** GET /notifications?before=<ISO date>&limit= — newest first, plus the unread count */
router.get('/', validate(z.object({ before: z.coerce.date().optional(), limit: z.coerce.number().int().min(1).max(50).default(30) }), 'query'), async (req: Request, res: Response) => {
  const { before, limit } = req.query as unknown as { before?: Date; limit: number };
  const userId = req.user!.sub;
  const [items, unread] = await Promise.all([
    prisma.notification.findMany({
      where: { userId, ...(before ? { createdAt: { lt: before } } : {}) },
      orderBy: { createdAt: 'desc' },
      take: limit,
      select: { id: true, title: true, body: true, data: true, readAt: true, createdAt: true },
    }),
    prisma.notification.count({ where: { userId, readAt: null } }),
  ]);
  successResponse(res, { items, unread, hasMore: items.length === limit });
});

/** GET /notifications/unread — just the badge count */
router.get('/unread', async (req: Request, res: Response) => {
  successResponse(res, { unread: await prisma.notification.count({ where: { userId: req.user!.sub, readAt: null } }) });
});

/** POST /notifications/read { ids?: string[] } — mark some, or all, as read */
router.post('/read', validate(z.object({ ids: z.array(z.string().uuid()).max(100).optional() })), async (req: Request, res: Response) => {
  const userId = req.user!.sub;
  const ids: string[] | undefined = req.body.ids;
  const { count } = await prisma.notification.updateMany({
    where: { userId, readAt: null, ...(ids ? { id: { in: ids } } : {}) },
    data: { readAt: new Date() },
  });
  successResponse(res, { marked: count });
});

export default router;
