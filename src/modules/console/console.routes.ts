import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { authenticate } from '../../middleware/auth.middleware';
import { requireAdmin } from '../../middleware/rbac.middleware';
import { validate } from '../../middleware/validate.middleware';
import { auditLog } from '../../middleware/audit.middleware';
import { successResponse, createdResponse } from '../../lib/response';
import { consoleService, ordersQuerySchema, cancelOrderSchema, auditQuerySchema, teamCreateSchema, teamUpdateSchema } from './console.service';
import { consoleDataService, driversQuerySchema, usersQuerySchema, buyBoxQuerySchema, daysSchema, emergencySchema } from './console-data.service';

/**
 * Admin console (/console/*). Every admin can read; writes are checked against their scopes
 * by requireAdmin (see lib/admin-scopes.ts) and land in the audit log.
 */
const router = Router();
router.use(authenticate, requireAdmin);

const q = <T extends z.ZodTypeAny>(schema: T) => validate(schema, 'query');
const rangeSchema = z.object({ days: z.coerce.number().int().refine((d) => [1, 7, 14, 30, 90].includes(d)).default(7) });

// ── Shell ──
router.get('/me', async (req: Request, res: Response) => successResponse(res, await consoleService.me(req.user!.sub, req.adminScopes ?? [])));
router.get('/health', async (_req: Request, res: Response) => successResponse(res, await consoleService.health()));
router.get('/search', q(z.object({ q: z.string().trim().max(80).default('') })), async (req: Request, res: Response) =>
  successResponse(res, await consoleService.search(String(req.query.q ?? ''))));

// ── Overview ──
router.get('/overview', q(rangeSchema), async (req: Request, res: Response) => successResponse(res, await consoleService.overview(Number(req.query.days))));
router.get('/map', q(z.object({ cityId: z.string().uuid().optional() })), async (req: Request, res: Response) =>
  successResponse(res, await consoleService.map(req.query.cityId as string | undefined)));

// ── Orders & fulfilment ──
router.get('/orders', q(ordersQuerySchema), async (req: Request, res: Response) => successResponse(res, await consoleService.orders(req.query as never)));
router.get('/orders/:id', async (req: Request, res: Response) => successResponse(res, await consoleService.order(req.params.id)));
router.post('/orders/:id/cancel', validate(cancelOrderSchema), auditLog({ action: 'ORDER_CANCELLED', targetType: 'MarketOrder', targetIdParam: 'id' }), async (req: Request, res: Response) =>
  successResponse(res, await consoleService.cancelOrder(req.params.id, req.user!.sub, req.body.reason ?? res.locals.auditReason), 'Order cancelled'));
router.get('/sla/accept', async (_req: Request, res: Response) => successResponse(res, await consoleService.acceptQueue()));
router.post('/sla/:id/nudge', auditLog({ action: 'DISPATCH_OVERRIDE', targetType: 'Shipment', targetIdParam: 'id' }), async (req: Request, res: Response) =>
  successResponse(res, await consoleService.nudgeStore(req.params.id), 'Store reminded'));
router.get('/failed-deliveries', q(daysSchema), async (req: Request, res: Response) => successResponse(res, await consoleService.failedDeliveries(Number(req.query.days))));

// ── Logistics ──
router.get('/drivers', q(driversQuerySchema), async (req: Request, res: Response) => successResponse(res, await consoleDataService.drivers(req.query as never)));
router.get('/drivers/:id', async (req: Request, res: Response) => successResponse(res, await consoleDataService.driver(req.params.id)));

// ── Providers & catalog ──
router.get('/approvals', async (_req: Request, res: Response) => successResponse(res, await consoleDataService.approvals()));
router.get('/branches', q(z.object({ q: z.string().trim().max(80).optional() })), async (req: Request, res: Response) =>
  successResponse(res, await consoleDataService.branches(req.query.q as string | undefined)));
router.get('/buybox', q(buyBoxQuerySchema), async (req: Request, res: Response) => successResponse(res, await consoleDataService.buyBox(req.query as never)));

// ── Users & emergency ──
router.get('/users', q(usersQuerySchema), async (req: Request, res: Response) => successResponse(res, await consoleDataService.users(req.query as never)));
router.get('/emergency', async (_req: Request, res: Response) => successResponse(res, await consoleDataService.emergencyContacts()));
const contactAudit = auditLog({ action: 'EMERGENCY_CONTACT_UPDATED', targetType: 'EmergencyContact', targetIdParam: 'id' });
router.post('/emergency', validate(emergencySchema), contactAudit, async (req: Request, res: Response) =>
  createdResponse(res, await consoleDataService.saveEmergencyContact(null, req.body), 'Contact added'));
router.put('/emergency/:id', validate(emergencySchema), contactAudit, async (req: Request, res: Response) =>
  successResponse(res, await consoleDataService.saveEmergencyContact(req.params.id, req.body), 'Contact saved'));
router.post('/emergency/:id/verify', contactAudit, async (req: Request, res: Response) =>
  successResponse(res, await consoleDataService.verifyEmergencyContact(req.params.id, req.user!.sub), 'Marked as checked'));

// ── Payments & ledger ──
router.get('/payments', q(daysSchema), async (req: Request, res: Response) => successResponse(res, await consoleDataService.payments(Number(req.query.days))));
router.get('/ledger/sellers', q(z.object({ q: z.string().trim().max(80).optional() })), async (req: Request, res: Response) =>
  successResponse(res, await consoleDataService.sellerLedger(req.query.q as string | undefined)));
router.get('/ledger/sellers/:id/statement.csv', q(daysSchema), async (req: Request, res: Response) => {
  const { filename, csv } = await consoleDataService.sellerStatement(req.params.id, Number(req.query.days));
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(csv);
});
router.get('/wallets', q(daysSchema.extend({ page: z.coerce.number().int().min(1).max(500).default(1) })), async (req: Request, res: Response) =>
  successResponse(res, await consoleDataService.wallets(Number(req.query.days), Number(req.query.page))));
router.get('/refunds', q(daysSchema), async (req: Request, res: Response) => successResponse(res, await consoleDataService.refunds(Number(req.query.days))));

// ── System ──
router.get('/audit', q(auditQuerySchema), async (req: Request, res: Response) => successResponse(res, await consoleService.audit(req.query as never)));
router.get('/team', async (_req: Request, res: Response) => successResponse(res, await consoleService.team()));
const teamAudit = auditLog({ action: 'ADMIN_TEAM_UPDATED', targetType: 'User', targetIdParam: 'id' });
router.post('/team', validate(teamCreateSchema), teamAudit, async (req: Request, res: Response) =>
  createdResponse(res, await consoleService.addTeamMember(req.body), 'Admin added'));
router.put('/team/:id', validate(teamUpdateSchema), teamAudit, async (req: Request, res: Response) =>
  successResponse(res, await consoleService.updateTeamMember(req.user!.sub, req.params.id, req.body), 'Access updated'));

export default router;
