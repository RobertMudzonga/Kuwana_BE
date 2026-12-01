import { OrderStatus, Prisma } from '@prisma/client';
import { z } from 'zod';
import prisma from '../../lib/prisma';
import { BadRequestError, NotFoundError } from '../../middleware/error.middleware';

/**
 * Food & service provider workspace: home (what needs doing, today's money, go-live checklist),
 * earnings per order net of Kuwana's commission, and reviews.
 */

const n = (v: unknown) => (v === null || v === undefined ? 0 : Number(v));
const DAY = 86_400_000;
const EARNING: OrderStatus[] = ['ACCEPTED', 'PREPARING', 'READY', 'OUT_FOR_DELIVERY', 'DELIVERED', 'COLLECTED'];

function startOfToday(now = new Date()) {
  const h = new Date(now.getTime() + 2 * 3600_000);
  h.setUTCHours(0, 0, 0, 0);
  return new Date(h.getTime() - 2 * 3600_000);
}

export const providerEarningsQuerySchema = z.object({
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  page: z.coerce.number().int().min(1).max(1000).default(1),
  format: z.enum(['json', 'csv']).default('json'),
});

async function myProvider(userId: string) {
  const p = await prisma.provider.findUnique({ where: { userId } });
  if (!p) throw new NotFoundError('Provider profile');
  return p;
}

const paging = (f: { format: string; page: number }): { skip?: number; take: number } => (f.format === 'csv' ? { take: 10_000 } : { skip: (f.page - 1) * 40, take: 40 });

const csvCell = (v: unknown) => {
  const s = v === null || v === undefined ? '' : String(v);
  if (/^-?\d+(\.\d+)?$/.test(s)) return s; // plain numbers (incl. negatives) are safe
  return /[",\n]/.test(s) || /^[=+\-@]/.test(s) ? `"${s.replace(/"/g, '""').replace(/^([=+\-@])/, "'$1")}"` : s;
};

export const providerWorkspaceService = {
  async summary(userId: string, now = new Date()) {
    const p = await myProvider(userId);
    const today = startOfToday(now);
    const week = new Date(today.getTime() - 6 * DAY);
    const earned = (since: Date) => prisma.order.aggregate({ where: { providerId: p.id, status: { in: EARNING }, createdAt: { gte: since } }, _sum: { subtotal: true, commission: true }, _count: true });
    const [waiting, active, todayAgg, weekAgg, services, reviews30, recent] = await Promise.all([
      prisma.order.findMany({ where: { providerId: p.id, status: 'PLACED' }, orderBy: { createdAt: 'asc' }, take: 10, select: { id: true, reference: true, createdAt: true, totalAmount: true, fulfilment: true, items: { select: { quantity: true } } } }),
      prisma.order.groupBy({ by: ['status'], where: { providerId: p.id, status: { in: ['ACCEPTED', 'PREPARING', 'READY', 'OUT_FOR_DELIVERY'] } }, _count: true }),
      earned(today),
      earned(week),
      prisma.service.findMany({ where: { providerId: p.id }, select: { isActive: true, isAvailable: true, stock: true } }),
      prisma.review.aggregate({ where: { providerId: p.id, createdAt: { gte: new Date(now.getTime() - 30 * DAY) } }, _avg: { rating: true }, _count: true }),
      prisma.review.findMany({ where: { providerId: p.id }, orderBy: { createdAt: 'desc' }, take: 3, select: { id: true, rating: true, comment: true, createdAt: true } }),
    ]);
    const count = (s: string) => active.find((a) => a.status === s)?._count ?? 0;
    const live = services.filter((s) => s.isActive);
    const net = (a: Awaited<ReturnType<typeof earned>>) => n(a._sum.subtotal) - n(a._sum.commission);

    // Go-live checklist: discoverable only when every step is done
    const steps = [
      { key: 'profile', label: 'Business name, category and phone', done: !!(p.businessName && p.phone) },
      { key: 'location', label: 'Location pinned on the map', done: p.lat != null && p.lng != null },
      { key: 'hours', label: 'Opening hours', done: !!p.openingHours },
      { key: 'services', label: 'At least one item or service listed', done: live.length > 0 },
      { key: 'approved', label: 'Approved by Kuwana', done: p.approvalStatus === 'APPROVED' },
      { key: 'open', label: 'Open for orders', done: p.isOpen },
    ];

    return {
      provider: {
        id: p.id, name: p.businessName, category: p.category, logoUrl: p.logoUrl, approvalStatus: p.approvalStatus, rejectionNote: p.rejectionNote,
        isOpen: p.isOpen, isVerified: p.isVerified, city: p.city, address: p.address, lat: p.lat, lng: p.lng, deliveryRadiusKm: p.deliveryRadiusKm,
        offersDelivery: p.offersDelivery, offersCollection: p.offersCollection, estimatedPrepMinutes: p.estimatedPrepMinutes, openingHours: p.openingHours,
      },
      steps,
      discoverable: steps.every((s) => s.done),
      queue: { new: waiting.length, accepted: count('ACCEPTED'), preparing: count('PREPARING'), ready: count('READY'), onTheWay: count('OUT_FOR_DELIVERY') },
      waiting: waiting.map((o) => ({ id: o.id, ref: o.reference, minutesWaiting: Math.round((now.getTime() - o.createdAt.getTime()) / 60000), totalUsd: n(o.totalAmount), fulfilment: o.fulfilment, items: o.items.reduce((a, i) => a + i.quantity, 0) })),
      today: { orders: todayAgg._count, salesUsd: n(todayAgg._sum.subtotal), netUsd: net(todayAgg) },
      week: { orders: weekAgg._count, salesUsd: n(weekAgg._sum.subtotal), netUsd: net(weekAgg) },
      services: { total: services.length, live: live.length, unavailable: live.filter((s) => !s.isAvailable || s.stock === 0).length },
      health: { rating: p.rating, reviewCount: p.reviewCount, rating30d: reviews30._avg.rating ? Math.round(reviews30._avg.rating * 10) / 10 : null, reviews30d: reviews30._count },
      recentReviews: recent,
    };
  },

  /** One line per order: what the buyer paid, Kuwana's commission, and what the provider keeps */
  async earnings(userId: string, f: z.infer<typeof providerEarningsQuerySchema>) {
    const p = await myProvider(userId);
    const to = f.to ?? new Date();
    const from = f.from ?? new Date(to.getTime() - 30 * DAY);
    if (from > to) throw new BadRequestError('The start date is after the end date');
    const where: Prisma.OrderWhereInput = { providerId: p.id, createdAt: { gte: from, lte: to }, status: { notIn: ['PENDING_PAYMENT'] } };
    const counted: Prisma.OrderWhereInput = { ...where, status: { in: EARNING } };
    const [total, sums, rows] = await Promise.all([
      prisma.order.count({ where }),
      prisma.order.aggregate({ where: counted, _sum: { subtotal: true, deliveryFee: true, commission: true, totalAmount: true }, _count: true }),
      prisma.order.findMany({
        where, orderBy: { createdAt: 'desc' }, ...paging(f),
        select: { id: true, reference: true, createdAt: true, status: true, paymentStatus: true, fulfilment: true, subtotal: true, deliveryFee: true, commission: true, totalAmount: true },
      }),
    ]);
    const items = rows.map((o) => {
      const counts = EARNING.includes(o.status);
      return {
        id: o.id, ref: o.reference, at: o.createdAt, status: o.status, paymentStatus: o.paymentStatus, fulfilment: o.fulfilment,
        salesUsd: n(o.subtotal), deliveryFeeUsd: n(o.deliveryFee), commissionUsd: n(o.commission), netUsd: counts ? n(o.subtotal) - n(o.commission) : 0, counts,
      };
    });
    const totals = { orders: sums._count, salesUsd: n(sums._sum.subtotal), deliveryFeesUsd: n(sums._sum.deliveryFee), commissionUsd: n(sums._sum.commission), netUsd: n(sums._sum.subtotal) - n(sums._sum.commission) };
    if (f.format === 'csv') {
      const head = ['Date', 'Order', 'Status', 'Payment', 'Sales USD', 'Delivery fee USD', 'Kuwana commission USD', 'You keep USD'];
      const lines = items.map((i) => [i.at.toISOString(), i.ref, i.status, i.paymentStatus, i.salesUsd.toFixed(2), i.deliveryFeeUsd.toFixed(2), i.commissionUsd.toFixed(2), i.netUsd.toFixed(2)].map(csvCell).join(','));
      lines.push(['', 'TOTAL', `${totals.orders} paid orders`, '', totals.salesUsd.toFixed(2), totals.deliveryFeesUsd.toFixed(2), totals.commissionUsd.toFixed(2), totals.netUsd.toFixed(2)].map(csvCell).join(','));
      return { csv: [head.join(','), ...lines].join('\n'), filename: `kuwana-earnings-${from.toISOString().slice(0, 10)}-${to.toISOString().slice(0, 10)}.csv` };
    }
    return { from, to, total, page: f.page, pageSize: 40, totals, items };
  },

  async reviews(userId: string, page: number) {
    const p = await myProvider(userId);
    const where = { providerId: p.id };
    const [total, rows, dist] = await Promise.all([
      prisma.review.count({ where }),
      prisma.review.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (page - 1) * 20, take: 20, select: { id: true, rating: true, comment: true, createdAt: true, orderId: true, order: { select: { reference: true } }, user: { select: { profile: { select: { fullName: true } } } } } }),
      prisma.review.groupBy({ by: ['rating'], where, _count: true }),
    ]);
    return {
      total, page, pageSize: 20, rating: p.rating, reviewCount: p.reviewCount,
      distribution: [5, 4, 3, 2, 1].map((stars) => ({ stars, count: dist.find((d) => d.rating === stars)?._count ?? 0 })),
      items: rows.map((r) => ({ id: r.id, rating: r.rating, comment: r.comment, at: r.createdAt, orderId: r.orderId, orderRef: r.order.reference, buyer: r.user.profile?.fullName?.split(' ')[0] ?? 'A buyer' })),
    };
  },
};
