import { Prisma } from '@prisma/client';
import { z } from 'zod';
import prisma from '../../lib/prisma';
import { isOpenAt, parseHours, DAYS } from '../../lib/opening-hours';
import { BadRequestError, ForbiddenError, NotFoundError } from '../../middleware/error.middleware';
import { StoreContext } from '../store/store.context';
import { pickupPinFor } from '../store/store-orders.service';
import { buyBoxService } from '../catalog/buybox.service';
import { branchesService } from '../branches/branches.service';
import { sellerBalances } from '../merchant/earnings.service';
import { currencyService } from '../currency/currency.service';

/**
 * Seller workspace: the store owner's (and branch staff's) home, quick search, catalog with
 * Buy Box competitiveness, one-tap stock / open-close, a filterable ledger and reviews.
 * Staff only ever see and touch their own branch (StoreContext.branchIds).
 */

const n = (v: unknown) => (v === null || v === undefined ? 0 : Number(v));
const DAY = 86_400_000;
const LOW_STOCK = 3;

/** Midnight in Harare (UTC+2) */
function startOfToday(now = new Date()) {
  const h = new Date(now.getTime() + 2 * 3600_000);
  h.setUTCHours(0, 0, 0, 0);
  return new Date(h.getTime() - 2 * 3600_000);
}

function todayHours(raw: unknown, now = new Date()) {
  const day = DAYS[new Date(now.getTime() + 2 * 3600_000).getUTCDay()];
  const slots = parseHours(raw)[day] ?? [];
  return slots.length ? slots.map(([a, b]) => `${a}–${b}`).join(', ') : 'Closed today';
}

/** Which branches this person may act on (optionally narrowed to one) */
function branchScope(ctx: StoreContext, branchId?: string) {
  if (branchId && !ctx.branchIds.includes(branchId)) throw new ForbiddenError('That branch is not yours');
  return branchId ? [branchId] : ctx.branchIds;
}

export const catalogQuerySchema = z.object({
  branchId: z.string().uuid().optional(),
  filter: z.enum(['all', 'low', 'out', 'paused', 'losing', 'winning']).default('all'),
  q: z.string().trim().max(80).optional(),
});
export const stockSchema = z.union([
  z.object({ stockQty: z.number().int().min(0).max(1_000_000) }),
  z.object({ delta: z.number().int().min(-1000).max(1000) }),
]);
export const activeSchema = z.object({ isActive: z.boolean() });
export const branchOpenSchema = z.object({ isPaused: z.boolean() });
export const ledgerQuerySchema = z.object({
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  branchId: z.string().uuid().optional(),
  currency: z.enum(['USD', 'ZWG']).optional(),
  type: z.enum(['SALES', 'REFUNDS', 'PAYOUTS', 'FEES', 'ADJUSTMENTS']).optional(),
  page: z.coerce.number().int().min(1).max(1000).default(1),
  format: z.enum(['json', 'csv']).default('json'),
});

const TYPE_FILTER: Record<string, Prisma.LedgerEntryWhereInput> = {
  SALES: { type: 'SALE' },
  REFUNDS: { type: 'REFUND' },
  PAYOUTS: { type: 'PAYOUT' },
  FEES: { OR: [{ type: { in: ['SHIPPING_FEE', 'COD_FEE'] } }, { commissionUsd: { gt: 0 } }] },
  ADJUSTMENTS: { type: 'ADJUSTMENT' },
};

const csvCell = (v: unknown) => {
  const s = v === null || v === undefined ? '' : String(v);
  if (/^-?\d+(\.\d+)?$/.test(s)) return s; // plain numbers (incl. negatives) are safe
  return /[",\n]/.test(s) || /^[=+\-@]/.test(s) ? `"${s.replace(/"/g, '""').replace(/^([=+\-@])/, "'$1")}"` : s;
};

export const sellerWorkspaceService = {
  /** Home: what needs doing now, today's numbers, and health */
  async summary(ctx: StoreContext, branchId?: string, now = new Date()) {
    const branchIds = branchScope(ctx, branchId);
    const today = startOfToday(now);
    const open = { storeBranchId: { in: branchIds }, order: { status: 'CONFIRMED' as const } };
    const [seller, branches, waiting, preparing, ready, returning, todayItems, offers, reviews, recentReviews, events] = await Promise.all([
      prisma.sellerProfile.findUniqueOrThrow({
        where: { id: ctx.sellerId },
        select: { businessName: true, slug: true, kycStatus: true, kycTier: true, rejectionNote: true, slaScore: true, ratingAvg: true, ratingCount: true, payoutHoldAt: true, payoutHoldReason: true, usdPayoutDetails: true, zigPayoutDetails: true, nationalId: true, taxNumber: true, logoUrl: true, phone: true },
      }),
      prisma.storeBranch.findMany({ where: { id: { in: ctx.branchIds } }, orderBy: { name: 'asc' }, select: { id: true, name: true, code: true, isActive: true, isPaused: true, operatingHours: true, locationVerifiedAt: true, suburb: { select: { name: true } }, city: { select: { name: true } } } }),
      prisma.shipment.findMany({ where: { ...open, status: 'PROCESSING', acceptedAt: null }, orderBy: { acceptBy: 'asc' }, select: { id: true, reference: true, acceptBy: true, storeBranch: { select: { name: true } }, items: { select: { quantity: true } } } }),
      prisma.shipment.findMany({ where: { ...open, status: 'PROCESSING', acceptedAt: { not: null } }, orderBy: { dispatchBy: 'asc' }, select: { id: true, reference: true, dispatchBy: true, storeBranch: { select: { name: true } } } }),
      prisma.shipment.count({ where: { ...open, status: 'PACKED', deliveryJob: { status: { in: ['OPEN', 'CLAIMED'] } } } }),
      prisma.shipment.count({ where: { storeBranchId: { in: branchIds }, deliveryJob: { status: 'RETURNING' } } }),
      prisma.marketOrderItem.aggregate({
        where: { sellerId: ctx.sellerId, shipment: { storeBranchId: { in: branchIds } }, order: { confirmedAt: { gte: today }, status: { not: 'CANCELLED' } } },
        _sum: { sellerNetUsd: true, lineTotalUsd: true, quantity: true }, _count: { orderId: true },
      }),
      prisma.offer.findMany({ where: { sellerId: ctx.sellerId, storeBranchId: { in: branchIds } }, select: { isActive: true, stockQty: true, isBuyBoxWinner: true } }),
      prisma.marketReview.aggregate({ where: { sellerId: ctx.sellerId, isHidden: false, createdAt: { gte: new Date(now.getTime() - 30 * DAY) } }, _avg: { storeRating: true }, _count: true }),
      prisma.marketReview.findMany({ where: { sellerId: ctx.sellerId, isHidden: false }, orderBy: { createdAt: 'desc' }, take: 3, select: { id: true, storeRating: true, comment: true, createdAt: true } }),
      prisma.storeOrderEvent.groupBy({ by: ['type'], where: { sellerId: ctx.sellerId, branchId: { in: branchIds }, createdAt: { gte: new Date(now.getTime() - 30 * DAY) } }, _count: true }),
    ]);
    const balances = ctx.isOwner ? await sellerBalances(ctx.sellerId) : null;
    const minutesTo = (d: Date | null) => (d ? Math.round((d.getTime() - now.getTime()) / 60000) : null);
    const ev = Object.fromEntries(events.map((e) => [e.type, e._count])) as Record<string, number>;
    const active = offers.filter((o) => o.isActive);

    // What stands between the store and selling: shown until done
    const kycSteps = [
      { key: 'details', label: 'Business details', done: !!(seller.nationalId || seller.taxNumber) },
      { key: 'branch', label: 'A branch with a map pin', done: branches.length > 0 },
      { key: 'pin', label: 'Branch pin checked by Kuwana', done: branches.some((b) => !!b.locationVerifiedAt) },
      { key: 'payout', label: 'Payout account (EcoCash or bank)', done: !!(seller.usdPayoutDetails || seller.zigPayoutDetails) },
      { key: 'offers', label: 'At least one product listed', done: offers.length > 0 },
      { key: 'approved', label: 'Approved by Kuwana', done: seller.kycStatus === 'APPROVED' },
    ];

    return {
      store: {
        name: seller.businessName, slug: seller.slug, logoUrl: seller.logoUrl, kycStatus: seller.kycStatus, kycTier: seller.kycTier,
        rejectionNote: seller.rejectionNote, payoutHold: seller.payoutHoldAt ? { since: seller.payoutHoldAt, reason: seller.payoutHoldReason } : null,
        isOwner: ctx.isOwner,
      },
      kycSteps,
      branches: branches.map((b) => ({
        id: b.id, name: b.name, code: b.code, area: [b.suburb?.name, b.city.name].filter(Boolean).join(', '),
        isActive: b.isActive, isPaused: b.isPaused, openNow: b.isActive && !b.isPaused && isOpenAt(b.operatingHours, now), todayHours: todayHours(b.operatingHours, now),
        pinChecked: !!b.locationVerifiedAt,
      })),
      queue: {
        new: waiting.length, preparing: preparing.length, ready, returning,
        overdue: waiting.filter((s) => s.acceptBy && s.acceptBy < now).length + preparing.filter((s) => s.dispatchBy && s.dispatchBy < now).length,
      },
      /** Most urgent first: accept deadlines, then pack deadlines */
      urgent: [
        ...waiting.map((s) => ({ shipmentId: s.id, reference: s.reference, stage: 'NEW' as const, dueAt: s.acceptBy, minutesLeft: minutesTo(s.acceptBy), branch: s.storeBranch?.name ?? null, items: s.items.reduce((a, i) => a + i.quantity, 0) })),
        ...preparing.map((s) => ({ shipmentId: s.id, reference: s.reference, stage: 'PREPARING' as const, dueAt: s.dispatchBy, minutesLeft: minutesTo(s.dispatchBy), branch: s.storeBranch?.name ?? null, items: null })),
      ].sort((a, b) => (a.minutesLeft ?? 1e9) - (b.minutesLeft ?? 1e9)).slice(0, 8),
      today: { orders: todayItems._count.orderId, units: todayItems._sum.quantity ?? 0, salesUsd: n(todayItems._sum.lineTotalUsd), earningsUsd: n(todayItems._sum.sellerNetUsd) },
      balances: balances ? { availableUsd: balances.availableUsd.toNumber(), pendingUsd: balances.pendingUsd.toNumber(), heldUsd: balances.heldUsd.toNumber(), inPayoutUsd: balances.inPayoutUsd.toNumber() } : null,
      stock: {
        listed: offers.length, active: active.length,
        out: active.filter((o) => o.stockQty <= 0).length,
        low: active.filter((o) => o.stockQty > 0 && o.stockQty <= LOW_STOCK).length,
        paused: offers.filter((o) => !o.isActive).length,
        winning: active.filter((o) => o.isBuyBoxWinner).length,
        losing: active.filter((o) => !o.isBuyBoxWinner && o.stockQty > 0).length,
      },
      health: {
        slaScore: n(seller.slaScore),
        rating: seller.ratingAvg, ratingCount: seller.ratingCount,
        rating30d: reviews._avg.storeRating ? Math.round(reviews._avg.storeRating * 10) / 10 : null, reviews30d: reviews._count,
        last30Days: { accepted: ev.ACCEPTED ?? 0, timedOut: ev.TIMED_OUT ?? 0, outOfStock: ev.OUT_OF_STOCK ?? 0, ready: ev.READY ?? 0 },
      },
      recentReviews,
    };
  },

  /** Order refs, parcel refs, products by title/SKU, and the 4-digit pickup PIN of a parcel waiting at the counter */
  async search(ctx: StoreContext, qRaw: string) {
    const q = qRaw.trim();
    if (q.length < 2) return { results: [] };
    const like = { contains: q, mode: 'insensitive' as const };
    const mine = { storeBranchId: { in: ctx.branchIds } };
    const [parcels, offers, counter] = await Promise.all([
      prisma.shipment.findMany({ where: { ...mine, OR: [{ reference: like }, { order: { reference: like } }] }, take: 8, orderBy: { createdAt: 'desc' }, select: { id: true, reference: true, status: true, acceptedAt: true, order: { select: { reference: true } }, storeBranch: { select: { name: true } } } }),
      prisma.offer.findMany({ where: { sellerId: ctx.sellerId, storeBranchId: { in: ctx.branchIds }, OR: [{ sellerSku: like }, { product: { OR: [{ title: like }, { sku: like }] } }] }, take: 8, select: { id: true, stockQty: true, isActive: true, priceUsd: true, product: { select: { title: true } }, storeBranch: { select: { name: true } } } }),
      /^\d{4}$/.test(q)
        ? prisma.deliveryJob.findMany({ where: { pickupBranchId: { in: ctx.branchIds }, status: { in: ['OPEN', 'CLAIMED'] } }, select: { id: true, shipment: { select: { id: true, reference: true } }, driver: { select: { user: { select: { profile: { select: { fullName: true } } } } } } } })
        : Promise.resolve([]),
    ]);
    const pinHits = counter.filter((j) => pickupPinFor(j.id) === q);
    return {
      results: [
        ...pinHits.map((j) => ({ type: 'pin', id: j.shipment.id, title: `PIN ${q} → parcel ${j.shipment.reference}`, subtitle: j.driver ? `Driver ${j.driver.user.profile?.fullName ?? ''}` : 'Waiting for a driver' })),
        ...parcels.map((s) => ({ type: 'parcel', id: s.id, title: `Parcel ${s.reference}`, subtitle: `Order ${s.order.reference} · ${s.status === 'PROCESSING' ? (s.acceptedAt ? 'preparing' : 'new') : s.status.toLowerCase().replace(/_/g, ' ')}${s.storeBranch ? ` · ${s.storeBranch.name}` : ''}` })),
        ...offers.map((o) => ({ type: 'product', id: o.id, title: o.product.title, subtitle: `${o.storeBranch?.name ?? ''} · $${n(o.priceUsd).toFixed(2)} · ${o.isActive ? `${o.stockQty} in stock` : 'paused'}` })),
      ],
    };
  },

  /** Offers with stock and how they compare to other stores selling the same product */
  async catalog(ctx: StoreContext, f: z.infer<typeof catalogQuerySchema>) {
    const branchIds = branchScope(ctx, f.branchId);
    const where: Prisma.OfferWhereInput = { sellerId: ctx.sellerId, storeBranchId: { in: branchIds } };
    if (f.q) where.product = { OR: [{ title: { contains: f.q, mode: 'insensitive' } }, { sku: { contains: f.q, mode: 'insensitive' } }] };
    if (f.filter === 'low') Object.assign(where, { isActive: true, stockQty: { gt: 0, lte: LOW_STOCK } });
    if (f.filter === 'out') Object.assign(where, { isActive: true, stockQty: { lte: 0 } });
    if (f.filter === 'paused') where.isActive = false;
    if (f.filter === 'winning') Object.assign(where, { isActive: true, isBuyBoxWinner: true });
    if (f.filter === 'losing') Object.assign(where, { isActive: true, isBuyBoxWinner: false, stockQty: { gt: 0 } });
    const [offers, rate] = await Promise.all([
      prisma.offer.findMany({
        where, orderBy: [{ isActive: 'desc' }, { stockQty: 'asc' }], take: 300,
        select: {
          id: true, priceUsd: true, listPriceUsd: true, stockQty: true, isActive: true, isBuyBoxWinner: true, prepTimeMins: true, sellerSku: true, updatedAt: true,
          storeBranch: { select: { id: true, name: true, isPaused: true } },
          product: {
            select: {
              id: true, title: true, slug: true, sku: true, status: true, images: { take: 1, orderBy: { sortOrder: 'asc' }, select: { thumbUrl: true, url: true } },
              offers: { where: { isActive: true, stockQty: { gt: 0 }, seller: { kycStatus: 'APPROVED' } }, select: { id: true, sellerId: true, priceUsd: true, prepTimeMins: true, isBuyBoxWinner: true } },
            },
          },
        },
      }),
      currencyService.getUsdToZwg(),
    ]);
    return {
      rate: rate ? rate.rate.toNumber() : null,
      lowStockAt: LOW_STOCK,
      items: offers.map((o) => {
        const others = o.product.offers.filter((x) => x.sellerId !== ctx.sellerId);
        const cheapestOther = others.length ? Math.min(...others.map((x) => n(x.priceUsd))) : null;
        const winner = o.product.offers.find((x) => x.isBuyBoxWinner);
        const price = n(o.priceUsd);
        const all = o.product.offers.map((x) => n(x.priceUsd)).sort((a, b) => a - b);
        const rank = o.isActive && o.stockQty > 0 ? all.filter((p) => p < price).length + 1 : null;
        // Plain-language advice the seller can act on
        let advice: string;
        if (!o.isActive) advice = 'Paused: buyers can’t see it.';
        else if (o.stockQty <= 0) advice = 'Out of stock: it can’t win the Buy Box until you add stock.';
        else if (o.storeBranch?.isPaused) advice = 'This branch is closed, so the offer is hidden.';
        else if (o.isBuyBoxWinner) advice = others.length ? `Winning. Next store is ${cheapestOther !== null && cheapestOther >= price ? `$${(cheapestOther - price).toFixed(2)} dearer` : 'close behind'}.` : 'Winning: you are the only store with stock.';
        else if (cheapestOther !== null && cheapestOther < price) advice = `Another store is $${(price - cheapestOther).toFixed(2)} cheaper. Match $${cheapestOther.toFixed(2)} to compete.`;
        else advice = 'Not winning: buyers nearer another store, or a faster store, see that one first.';
        return {
          id: o.id, sellerSku: o.sellerSku, priceUsd: price, listPriceUsd: o.listPriceUsd ? n(o.listPriceUsd) : null, stockQty: o.stockQty, isActive: o.isActive,
          prepTimeMins: o.prepTimeMins, updatedAt: o.updatedAt, branch: o.storeBranch,
          product: { id: o.product.id, title: o.product.title, slug: o.product.slug, sku: o.product.sku, status: o.product.status, image: o.product.images[0]?.thumbUrl ?? o.product.images[0]?.url ?? null },
          stockLevel: !o.isActive ? 'PAUSED' : o.stockQty <= 0 ? 'OUT' : o.stockQty <= LOW_STOCK ? 'LOW' : 'OK',
          buyBox: {
            winning: o.isBuyBoxWinner, rank, competitors: others.length, cheapestOtherUsd: cheapestOther,
            winnerPriceUsd: winner ? n(winner.priceUsd) : null, fastestPrepMins: o.product.offers.length ? Math.min(...o.product.offers.map((x) => x.prepTimeMins)) : null,
            advice,
          },
        };
      }),
    };
  },

  async offerFor(ctx: StoreContext, offerId: string) {
    const offer = await prisma.offer.findUnique({ where: { id: offerId }, select: { id: true, sellerId: true, storeBranchId: true, productId: true, stockQty: true } });
    if (!offer || offer.sellerId !== ctx.sellerId || (offer.storeBranchId && !ctx.branchIds.includes(offer.storeBranchId))) throw new NotFoundError('Offer');
    return offer;
  },

  /** One-tap stock: set a count or add/remove some */
  async setStock(ctx: StoreContext, offerId: string, dto: z.infer<typeof stockSchema>) {
    const offer = await this.offerFor(ctx, offerId);
    const next = 'stockQty' in dto ? dto.stockQty : Math.max(0, offer.stockQty + dto.delta);
    const updated = await prisma.$transaction(async (tx) => {
      const u = await tx.offer.update({ where: { id: offerId }, data: { stockQty: next }, select: { id: true, stockQty: true, isActive: true } });
      await buyBoxService.recomputeProduct(offer.productId, tx);
      return u;
    });
    return { ...updated, isBuyBoxWinner: (await prisma.offer.findUniqueOrThrow({ where: { id: offerId }, select: { isBuyBoxWinner: true } })).isBuyBoxWinner };
  },

  async setActive(ctx: StoreContext, offerId: string, isActive: boolean) {
    const offer = await this.offerFor(ctx, offerId);
    return prisma.$transaction(async (tx) => {
      const u = await tx.offer.update({ where: { id: offerId }, data: { isActive }, select: { id: true, stockQty: true, isActive: true } });
      await buyBoxService.recomputeProduct(offer.productId, tx);
      return u;
    });
  },

  /** Open or close a branch now (staff can do their own branch) */
  async setBranchOpen(ctx: StoreContext, branchId: string, isPaused: boolean) {
    branchScope(ctx, branchId);
    await branchesService.update(ctx.sellerId, branchId, { isPaused });
    const b = await prisma.storeBranch.findUniqueOrThrow({ where: { id: branchId }, select: { id: true, isPaused: true, isActive: true, operatingHours: true } });
    return { id: b.id, isPaused: b.isPaused, openNow: b.isActive && !b.isPaused && isOpenAt(b.operatingHours, new Date()) };
  },

  /** Every money movement for the store, filterable by period, branch, currency and kind */
  async ledger(ctx: StoreContext, f: z.infer<typeof ledgerQuerySchema>) {
    if (!ctx.isOwner) throw new ForbiddenError('Only the store owner can see the ledger');
    const to = f.to ?? new Date();
    const from = f.from ?? new Date(to.getTime() - 30 * DAY);
    if (from > to) throw new BadRequestError('The start date is after the end date');
    const where: Prisma.LedgerEntryWhereInput = { sellerId: ctx.sellerId, createdAt: { gte: from, lte: to } };
    const and: Prisma.LedgerEntryWhereInput[] = [];
    if (f.branchId) {
      branchScope(ctx, f.branchId);
      and.push({ shipmentId: { in: (await prisma.shipment.findMany({ where: { storeBranchId: f.branchId, sellerId: ctx.sellerId }, select: { id: true } })).map((s) => s.id) } });
    }
    if (f.currency) and.push({ currency: f.currency });
    if (f.type) and.push(TYPE_FILTER[f.type]);
    if (and.length) where.AND = and;

    const select = {
      id: true, type: true, createdAt: true, currency: true, exchangeRateAtTx: true, grossUsd: true, grossTx: true, commissionUsd: true, fulfilmentFeeUsd: true, sellerNetUsd: true, memo: true, shipmentId: true,
      order: { select: { id: true, reference: true } },
    } satisfies Prisma.LedgerEntrySelect;
    const paging: { skip?: number; take: number } = f.format === 'csv' ? { take: 10_000 } : { skip: (f.page - 1) * 40, take: 40 };
    const [total, sums, rows] = await Promise.all([
      prisma.ledgerEntry.count({ where }),
      prisma.ledgerEntry.aggregate({ where, _sum: { grossUsd: true, commissionUsd: true, fulfilmentFeeUsd: true, sellerNetUsd: true } }),
      prisma.ledgerEntry.findMany({ where, orderBy: { createdAt: 'desc' }, ...paging, select }),
    ]);
    const shipmentIds = [...new Set(rows.map((r) => r.shipmentId).filter((x): x is string => !!x))];
    const branchOf = new Map((await prisma.shipment.findMany({ where: { id: { in: shipmentIds } }, select: { id: true, storeBranch: { select: { name: true } } } })).map((s) => [s.id, s.storeBranch?.name ?? null]));
    const KIND: Record<string, string> = { SALE: 'Sale', SHIPPING_FEE: 'Delivery fee', COD_FEE: 'Cash-on-delivery fee', REFUND: 'Refund', PAYOUT: 'Payout', ADJUSTMENT: 'Adjustment', WALLET_CREDIT: 'Wallet credit', WALLET_DEBIT: 'Wallet debit', COD_COLLECTED: 'Cash collected' };
    const items = rows.map((r) => ({
      id: r.id, at: r.createdAt, type: r.type, label: KIND[r.type] ?? r.type, orderId: r.order?.id ?? null, orderRef: r.order?.reference ?? null,
      branch: r.shipmentId ? branchOf.get(r.shipmentId) ?? null : null, currency: r.currency, rate: n(r.exchangeRateAtTx),
      grossUsd: n(r.grossUsd), grossTx: n(r.grossTx), feesUsd: n(r.commissionUsd) + n(r.fulfilmentFeeUsd), netUsd: n(r.sellerNetUsd), memo: r.memo,
    }));
    const totals = { grossUsd: n(sums._sum.grossUsd), feesUsd: n(sums._sum.commissionUsd) + n(sums._sum.fulfilmentFeeUsd), netUsd: n(sums._sum.sellerNetUsd), entries: total };
    if (f.format === 'csv') {
      const head = ['Date', 'Kind', 'Order', 'Branch', 'Currency', 'Amount (paid currency)', 'Gross USD', 'Fees USD', 'Your net USD', 'Note'];
      const lines = items.map((i) => [i.at.toISOString(), i.label, i.orderRef ?? '', i.branch ?? '', i.currency, i.grossTx.toFixed(2), i.grossUsd.toFixed(2), i.feesUsd.toFixed(2), i.netUsd.toFixed(2), i.memo ?? ''].map(csvCell).join(','));
      lines.push(['', 'TOTAL', '', '', '', '', totals.grossUsd.toFixed(2), totals.feesUsd.toFixed(2), totals.netUsd.toFixed(2), `${from.toISOString().slice(0, 10)} to ${to.toISOString().slice(0, 10)}`].map(csvCell).join(','));
      return { csv: [head.join(','), ...lines].join('\n'), filename: `kuwana-ledger-${from.toISOString().slice(0, 10)}-${to.toISOString().slice(0, 10)}.csv` };
    }
    return { from, to, total, page: f.page, pageSize: 40, totals, items };
  },

  /** Store reviews with the matching performance numbers */
  async reviews(ctx: StoreContext, page: number) {
    const where = { sellerId: ctx.sellerId, isHidden: false };
    const [total, rows, dist] = await Promise.all([
      prisma.marketReview.count({ where }),
      prisma.marketReview.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (page - 1) * 20, take: 20, select: { id: true, storeRating: true, comment: true, createdAt: true, orderId: true, shipmentId: true } }),
      prisma.marketReview.groupBy({ by: ['storeRating'], where, _count: true }),
    ]);
    const refs = new Map((await prisma.shipment.findMany({ where: { id: { in: rows.map((r) => r.shipmentId) } }, select: { id: true, reference: true, storeBranch: { select: { name: true } } } })).map((s) => [s.id, s]));
    return {
      total, page, pageSize: 20,
      distribution: [5, 4, 3, 2, 1].map((stars) => ({ stars, count: dist.find((d) => d.storeRating === stars)?._count ?? 0 })),
      items: rows.map((r) => ({ id: r.id, rating: r.storeRating, comment: r.comment, at: r.createdAt, parcel: refs.get(r.shipmentId)?.reference ?? null, branch: refs.get(r.shipmentId)?.storeBranch?.name ?? null })),
    };
  },
};
