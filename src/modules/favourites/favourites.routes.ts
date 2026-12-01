import { Router, Request, Response } from 'express';
import { z } from 'zod';
import prisma from '../../lib/prisma';
import { authenticate } from '../../middleware/auth.middleware';
import { validate } from '../../middleware/validate.middleware';
import { successResponse, createdResponse } from '../../lib/response';
import { NotFoundError } from '../../middleware/error.middleware';
import { serviceInclude } from '../../lib/serializers';
import { currencyService, money } from '../currency/currency.service';

const router = Router();
router.use(authenticate);

/** Returns the favourited services (same shape as GET /services) */
router.get('/', async (req: Request, res: Response) => {
  const favourites = await prisma.favourite.findMany({
    where: { userId: req.user!.sub, service: { isActive: true } },
    orderBy: { createdAt: 'desc' },
    include: { service: { include: serviceInclude } },
  });
  successResponse(res, favourites.map((f) => f.service));
});

router.post('/', validate(z.object({ serviceId: z.string().uuid() })), async (req: Request, res: Response) => {
  const service = await prisma.service.findFirst({ where: { id: req.body.serviceId, isActive: true } });
  if (!service) throw new NotFoundError('Service');
  // Idempotent: favouriting twice is not an error
  await prisma.favourite.upsert({
    where: { userId_serviceId: { userId: req.user!.sub, serviceId: service.id } },
    update: {},
    create: { userId: req.user!.sub, serviceId: service.id },
  });
  createdResponse(res, null, 'Added to favourites');
});

// ── Catalog products ──

/** GET /favourites/products — saved catalog products with their current best price */
router.get('/products', async (req: Request, res: Response) => {
  const saved = await prisma.productFavourite.findMany({ where: { userId: req.user!.sub }, orderBy: { createdAt: 'desc' }, take: 200 });
  const products = await prisma.product.findMany({
    where: { id: { in: saved.map((f) => f.productId) }, status: 'ACTIVE' },
    select: {
      id: true, slug: true, title: true, ratingAvg: true, ratingCount: true, buyBoxPriceUsd: true, inStock: true,
      brand: { select: { name: true } }, images: { select: { url: true }, orderBy: { sortOrder: 'asc' }, take: 1 },
    },
  });
  const rate = await currencyService.getUsdToZwg();
  const order = new Map(saved.map((f, i) => [f.productId, i]));
  successResponse(res, products
    .sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0))
    .map((p) => ({
      id: p.id, slug: p.slug, title: p.title, brand: p.brand?.name ?? null, image: p.images[0]?.url ?? null,
      price: p.buyBoxPriceUsd ? money(p.buyBoxPriceUsd, rate) : null, inStock: p.inStock, ratingAvg: p.ratingAvg, ratingCount: p.ratingCount,
    })));
});

/** GET /favourites/products/ids — just the ids, for heart icons */
router.get('/products/ids', async (req: Request, res: Response) => {
  const rows = await prisma.productFavourite.findMany({ where: { userId: req.user!.sub }, select: { productId: true } });
  successResponse(res, rows.map((r) => r.productId));
});

router.post('/products', validate(z.object({ productId: z.string().uuid() })), async (req: Request, res: Response) => {
  const product = await prisma.product.findFirst({ where: { id: req.body.productId, status: 'ACTIVE' }, select: { id: true } });
  if (!product) throw new NotFoundError('Product');
  await prisma.productFavourite.upsert({
    where: { userId_productId: { userId: req.user!.sub, productId: product.id } },
    update: {},
    create: { userId: req.user!.sub, productId: product.id },
  });
  createdResponse(res, null, 'Saved');
});

router.delete('/products/:productId', async (req: Request, res: Response) => {
  await prisma.productFavourite.deleteMany({ where: { userId: req.user!.sub, productId: req.params.productId } });
  successResponse(res, null, 'Removed');
});

router.delete('/:serviceId', async (req: Request, res: Response) => {
  await prisma.favourite.deleteMany({ where: { userId: req.user!.sub, serviceId: req.params.serviceId } });
  successResponse(res, null, 'Removed from favourites');
});

export default router;
