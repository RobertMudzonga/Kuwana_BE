import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { authenticate } from '../../middleware/auth.middleware';
import { requireProvider } from '../../middleware/rbac.middleware';
import { validate } from '../../middleware/validate.middleware';
import { auditLog } from '../../middleware/audit.middleware';
import { successResponse } from '../../lib/response';
import { storeContext } from '../store/store.context';
import { sellerWorkspaceService, catalogQuerySchema, stockSchema, activeSchema, branchOpenSchema, ledgerQuerySchema } from './seller-workspace.service';
import { providerWorkspaceService, providerEarningsQuerySchema } from './provider-workspace.service';

/**
 * Workspaces for the people who sell on Kuwana:
 *   /workspace/seller/*   store owners and branch staff (branch-scoped)
 *   /workspace/provider/* food & service providers
 */
const router = Router();
router.use(authenticate);

const sendCsv = (res: Response, out: { csv: string; filename: string }) => {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${out.filename}"`);
  res.send(out.csv);
};
const page = z.object({ page: z.coerce.number().int().min(1).max(1000).default(1) });

// ── Sellers (stores) ──
const seller = Router();
seller.use(async (req: Request, _res: Response, next: NextFunction) => {
  try {
    req.store = await storeContext(req.user!);
    next();
  } catch (e) {
    next(e);
  }
});
seller.get('/summary', validate(z.object({ branchId: z.string().uuid().optional() }), 'query'), async (req: Request, res: Response) =>
  successResponse(res, await sellerWorkspaceService.summary(req.store!, req.query.branchId as string | undefined)));
seller.get('/search', validate(z.object({ q: z.string().trim().max(80).default('') }), 'query'), async (req: Request, res: Response) =>
  successResponse(res, await sellerWorkspaceService.search(req.store!, String(req.query.q))));
seller.get('/catalog', validate(catalogQuerySchema, 'query'), async (req: Request, res: Response) =>
  successResponse(res, await sellerWorkspaceService.catalog(req.store!, req.query as never)));
const offerAudit = auditLog({ action: 'OFFER_UPDATED', targetType: 'Offer', targetIdParam: 'id' });
seller.post('/offers/:id/stock', validate(stockSchema), offerAudit, async (req: Request, res: Response) =>
  successResponse(res, await sellerWorkspaceService.setStock(req.store!, req.params.id, req.body), 'Stock updated'));
seller.post('/offers/:id/active', validate(activeSchema), offerAudit, async (req: Request, res: Response) =>
  successResponse(res, await sellerWorkspaceService.setActive(req.store!, req.params.id, req.body.isActive), req.body.isActive ? 'Back on sale' : 'Paused'));
seller.post('/branches/:id/open', validate(branchOpenSchema), auditLog({ action: 'BRANCH_UPDATED', targetType: 'StoreBranch', targetIdParam: 'id' }), async (req: Request, res: Response) =>
  successResponse(res, await sellerWorkspaceService.setBranchOpen(req.store!, req.params.id, req.body.isPaused), req.body.isPaused ? 'Branch closed for now' : 'Branch open'));
seller.get('/ledger', validate(ledgerQuerySchema, 'query'), async (req: Request, res: Response) => {
  const out = await sellerWorkspaceService.ledger(req.store!, req.query as never);
  if ('csv' in out && out.csv) return sendCsv(res, out as { csv: string; filename: string });
  successResponse(res, out);
});
seller.get('/reviews', validate(page, 'query'), async (req: Request, res: Response) =>
  successResponse(res, await sellerWorkspaceService.reviews(req.store!, Number(req.query.page))));
router.use('/seller', seller);

// ── Providers (food & services) ──
const provider = Router();
provider.use(requireProvider);
provider.get('/summary', async (req: Request, res: Response) => successResponse(res, await providerWorkspaceService.summary(req.user!.sub)));
provider.get('/earnings', validate(providerEarningsQuerySchema, 'query'), async (req: Request, res: Response) => {
  const out = await providerWorkspaceService.earnings(req.user!.sub, req.query as never);
  if ('csv' in out && out.csv) return sendCsv(res, out as { csv: string; filename: string });
  successResponse(res, out);
});
provider.get('/reviews', validate(page, 'query'), async (req: Request, res: Response) =>
  successResponse(res, await providerWorkspaceService.reviews(req.user!.sub, Number(req.query.page))));
router.use('/provider', provider);

export default router;
