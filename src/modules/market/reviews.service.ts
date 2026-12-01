import { z } from 'zod';
import { Prisma } from '@prisma/client';
import prisma from '../../lib/prisma';
import { BadRequestError, NotFoundError } from '../../middleware/error.middleware';

/**
 * Ratings and reviews for marketplace orders. A buyer rates each delivered parcel once: the store that packed
 * it, the driver who delivered it (store deliveries only), and each product in it. Averages on stores, drivers
 * and products are recomputed from the reviews, so they are always exact.
 */
export const REVIEW_WINDOW_DAYS = 30;
const RECEIVED = ['DELIVERED', 'COLLECTED'] as const;

const stars = z.number().int().min(1).max(5);
export const submitReviewsSchema = z.object({
  shipments: z.array(z.object({
    shipmentId: z.string().uuid(),
    storeRating: stars,
    driverRating: stars.optional(),
    comment: z.string().trim().max(1000).optional(),
    items: z.array(z.object({ orderItemId: z.string().uuid(), rating: stars, comment: z.string().trim().max(1000).optional() })).default([]),
  })).min(1).max(20),
});
export type SubmitReviewsDto = z.infer<typeof submitReviewsSchema>;

type Tx = Prisma.TransactionClient;

const firstNameAndInitial = (full?: string | null) => {
  const parts = (full ?? '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length || parts[0] === 'Deleted') return 'Kuwana shopper';
  return parts.length > 1 ? `${parts[0]} ${parts[parts.length - 1][0]}.` : parts[0];
};

async function recompute(tx: Tx, ids: { sellerIds: string[]; driverIds: string[]; productIds: string[] }) {
  for (const sellerId of new Set(ids.sellerIds)) {
    const a = await tx.marketReview.aggregate({ where: { sellerId, isHidden: false }, _avg: { storeRating: true }, _count: { _all: true } });
    await tx.sellerProfile.update({ where: { id: sellerId }, data: { ratingAvg: round1(a._avg.storeRating), ratingCount: a._count._all } });
  }
  for (const driverId of new Set(ids.driverIds)) {
    const a = await tx.marketReview.aggregate({ where: { driverId, driverRating: { not: null }, isHidden: false }, _avg: { driverRating: true }, _count: { driverRating: true } });
    await tx.driverProfile.update({ where: { id: driverId }, data: { ratingAvg: round1(a._avg.driverRating), ratingCount: a._count.driverRating } });
  }
  for (const productId of new Set(ids.productIds)) await recomputeProduct(tx, productId);
}

async function recomputeProduct(tx: Tx, productId: string) {
  const a = await tx.productReview.aggregate({ where: { productId, isHidden: false }, _avg: { rating: true }, _count: { _all: true } });
  await tx.product.update({ where: { id: productId }, data: { ratingAvg: round1(a._avg.rating), ratingCount: a._count._all } });
}

const round1 = (n: number | null) => (n == null ? 0 : Math.round(n * 10) / 10);

export const reviewsService = {
  /** What the buyer can still rate on this order, and what they already rated */
  async forOrder(userId: string, orderId: string) {
    const order = await prisma.marketOrder.findFirst({
      where: { id: orderId, userId },
      include: {
        shipments: {
          include: {
            items: { select: { id: true, title: true, productId: true, quantity: true } },
            storeBranch: { select: { name: true, seller: { select: { businessName: true } } } },
            seller: { select: { businessName: true } },
            deliveryJob: { select: { driverId: true, driver: { select: { user: { select: { profile: { select: { fullName: true } } } } } } } },
          },
        },
      },
    });
    if (!order) throw new NotFoundError('Order');
    const shipmentIds = order.shipments.map((s) => s.id);
    const [done, itemReviews] = await Promise.all([
      prisma.marketReview.findMany({ where: { shipmentId: { in: shipmentIds } } }),
      prisma.productReview.findMany({ where: { orderItemId: { in: order.shipments.flatMap((s) => s.items.map((i) => i.id)) } } }),
    ]);
    const cutoff = Date.now() - REVIEW_WINDOW_DAYS * 86_400_000;

    return order.shipments.map((s) => {
      const review = done.find((r) => r.shipmentId === s.id);
      const received = (RECEIVED as readonly string[]).includes(s.status);
      const receivedAt = s.deliveredAt ?? s.updatedAt;
      const driverName = s.deliveryJob?.driver?.user.profile?.fullName?.split(' ')[0] ?? null;
      return {
        shipmentId: s.id,
        reference: s.reference,
        store: s.storeBranch ? `${s.storeBranch.seller.businessName} · ${s.storeBranch.name}` : s.seller?.businessName ?? 'Kuwana',
        driver: s.deliveryJob?.driverId ? { name: driverName } : null,
        canReview: received && !review && receivedAt.getTime() >= cutoff,
        reason: !received ? 'Not delivered yet' : review ? null : receivedAt.getTime() < cutoff ? `Reviews close ${REVIEW_WINDOW_DAYS} days after delivery` : null,
        review: review ? { storeRating: review.storeRating, driverRating: review.driverRating, comment: review.comment, createdAt: review.createdAt } : null,
        items: s.items.map((i) => {
          const r = itemReviews.find((x) => x.orderItemId === i.id);
          return { orderItemId: i.id, productId: i.productId, title: i.title, quantity: i.quantity, rating: r?.rating ?? null, comment: r?.comment ?? null };
        }),
      };
    });
  },

  async submit(userId: string, orderId: string, dto: SubmitReviewsDto) {
    const reviewable = await this.forOrder(userId, orderId);
    await prisma.$transaction(async (tx) => {
      const touched = { sellerIds: [] as string[], driverIds: [] as string[], productIds: [] as string[] };
      for (const input of dto.shipments) {
        const s = reviewable.find((x) => x.shipmentId === input.shipmentId);
        if (!s) throw new NotFoundError('Parcel');
        if (!s.canReview) throw new BadRequestError(s.reason ?? `Parcel ${s.reference} is already rated`);
        const sh = await tx.shipment.findUniqueOrThrow({
          where: { id: s.shipmentId },
          select: { sellerId: true, storeBranch: { select: { sellerId: true } }, deliveryJob: { select: { driverId: true } }, items: { select: { id: true, productId: true, sellerId: true } } },
        });
        const sellerId = sh.storeBranch?.sellerId ?? sh.sellerId;
        if (!sellerId) throw new BadRequestError('This parcel has no store to rate');
        const driverId = sh.deliveryJob?.driverId ?? null;

        await tx.marketReview.create({
          data: {
            shipmentId: s.shipmentId, orderId, userId, sellerId, storeRating: input.storeRating,
            driverId: driverId && input.driverRating ? driverId : null,
            driverRating: driverId ? input.driverRating ?? null : null,
            comment: input.comment || null,
          },
        });
        touched.sellerIds.push(sellerId);
        if (driverId && input.driverRating) touched.driverIds.push(driverId);

        for (const it of input.items) {
          const item = sh.items.find((i) => i.id === it.orderItemId);
          if (!item) throw new BadRequestError('That item isn’t in this parcel');
          await tx.productReview.create({
            data: { orderItemId: item.id, productId: item.productId, sellerId: item.sellerId, userId, rating: it.rating, comment: it.comment || null },
          });
          touched.productIds.push(item.productId);
        }
      }
      await recompute(tx, touched);
    });
    return this.forOrder(userId, orderId);
  },

  /** Public: a product's reviews, newest first, with the star breakdown */
  async forProduct(idOrSlug: string, page = 1, limit = 10) {
    const product = await prisma.product.findFirst({ where: { OR: [{ id: idOrSlug }, { slug: idOrSlug }] }, select: { id: true, ratingAvg: true, ratingCount: true } });
    if (!product) throw new NotFoundError('Product');
    const where = { productId: product.id, isHidden: false };
    const [rows, breakdown] = await Promise.all([
      prisma.productReview.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (page - 1) * limit, take: limit }),
      prisma.productReview.groupBy({ by: ['rating'], where, _count: { _all: true } }),
    ]);
    const users = await prisma.userProfile.findMany({ where: { userId: { in: rows.map((r) => r.userId) } }, select: { userId: true, fullName: true } });
    return {
      ratingAvg: product.ratingAvg,
      ratingCount: product.ratingCount,
      breakdown: [5, 4, 3, 2, 1].map((stars) => ({ stars, count: breakdown.find((b) => b.rating === stars)?._count._all ?? 0 })),
      reviews: rows.map((r) => ({
        id: r.id, rating: r.rating, comment: r.comment, createdAt: r.createdAt,
        author: firstNameAndInitial(users.find((u) => u.userId === r.userId)?.fullName),
        verifiedPurchase: true,
      })),
    };
  },

  /** Admin: hide or show a product review (abuse, personal details); the average follows */
  async setHidden(reviewId: string, hidden: boolean) {
    return prisma.$transaction(async (tx) => {
      const r = await tx.productReview.update({ where: { id: reviewId }, data: { isHidden: hidden } });
      await recomputeProduct(tx, r.productId);
      return { id: r.id, isHidden: r.isHidden };
    });
  },

  /** Admin: hide or show a store/driver review; both averages follow */
  async setStoreReviewHidden(reviewId: string, hidden: boolean) {
    return prisma.$transaction(async (tx) => {
      const r = await tx.marketReview.update({ where: { id: reviewId }, data: { isHidden: hidden } });
      await recompute(tx, { sellerIds: [r.sellerId], driverIds: r.driverId ? [r.driverId] : [], productIds: [] });
      return { id: r.id, isHidden: r.isHidden };
    });
  },

  /** Public: a store's recent reviews that have a comment */
  async forStore(sellerId: string, limit = 10) {
    const rows = await prisma.marketReview.findMany({
      where: { sellerId, isHidden: false, comment: { not: null } },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
    const users = await prisma.userProfile.findMany({ where: { userId: { in: rows.map((r) => r.userId) } }, select: { userId: true, fullName: true } });
    return rows.map((r) => ({ id: r.id, rating: r.storeRating, comment: r.comment, createdAt: r.createdAt, author: firstNameAndInitial(users.find((u) => u.userId === r.userId)?.fullName) }));
  },

  /** Admin: browse reviews, newest first. filter: all | low (1–2 stars) | hidden */
  async adminList(type: 'product' | 'store', filter: 'all' | 'low' | 'hidden', page = 1, limit = 30) {
    const skip = (page - 1) * limit;
    if (type === 'product') {
      const where: Prisma.ProductReviewWhereInput = filter === 'hidden' ? { isHidden: true } : filter === 'low' ? { rating: { lte: 2 } } : {};
      const [rows, total] = await Promise.all([
        prisma.productReview.findMany({ where, orderBy: { createdAt: 'desc' }, skip, take: limit }),
        prisma.productReview.count({ where }),
      ]);
      const [products, users] = await Promise.all([
        prisma.product.findMany({ where: { id: { in: rows.map((r) => r.productId) } }, select: { id: true, title: true, slug: true } }),
        prisma.userProfile.findMany({ where: { userId: { in: rows.map((r) => r.userId) } }, select: { userId: true, fullName: true } }),
      ]);
      return {
        total,
        items: rows.map((r) => ({
          id: r.id, type: 'product' as const, rating: r.rating, comment: r.comment, isHidden: r.isHidden, createdAt: r.createdAt,
          subject: products.find((p) => p.id === r.productId)?.title ?? 'Product', subjectSlug: products.find((p) => p.id === r.productId)?.slug ?? null,
          author: users.find((u) => u.userId === r.userId)?.fullName ?? 'Buyer',
        })),
      };
    }
    const where: Prisma.MarketReviewWhereInput = filter === 'hidden' ? { isHidden: true } : filter === 'low' ? { OR: [{ storeRating: { lte: 2 } }, { driverRating: { lte: 2 } }] } : {};
    const [rows, total] = await Promise.all([
      prisma.marketReview.findMany({ where, orderBy: { createdAt: 'desc' }, skip, take: limit }),
      prisma.marketReview.count({ where }),
    ]);
    const [sellers, users, drivers] = await Promise.all([
      prisma.sellerProfile.findMany({ where: { id: { in: rows.map((r) => r.sellerId) } }, select: { id: true, businessName: true, slug: true } }),
      prisma.userProfile.findMany({ where: { userId: { in: rows.map((r) => r.userId) } }, select: { userId: true, fullName: true } }),
      prisma.driverProfile.findMany({ where: { id: { in: rows.map((r) => r.driverId).filter((x): x is string => !!x) } }, select: { id: true, user: { select: { profile: { select: { fullName: true } } } } } }),
    ]);
    return {
      total,
      items: rows.map((r) => ({
        id: r.id, type: 'store' as const, rating: r.storeRating, driverRating: r.driverRating, comment: r.comment, isHidden: r.isHidden, createdAt: r.createdAt,
        subject: sellers.find((s) => s.id === r.sellerId)?.businessName ?? 'Store', subjectSlug: sellers.find((s) => s.id === r.sellerId)?.slug ?? null,
        driver: r.driverId ? drivers.find((d) => d.id === r.driverId)?.user.profile?.fullName ?? 'Driver' : null,
        author: users.find((u) => u.userId === r.userId)?.fullName ?? 'Buyer',
      })),
    };
  },
};
