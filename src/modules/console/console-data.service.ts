import { Prisma } from '@prisma/client';
import { z } from 'zod';
import prisma from '../../lib/prisma';
import { isOpenAt, parseHours } from '../../lib/opening-hours';
import { NotFoundError } from '../../middleware/error.middleware';
import { sellerBalances } from '../merchant/earnings.service';

/**
 * Admin console directories and money views: drivers, approvals, branches, Buy Box health,
 * buyers, the emergency directory, payment gateways, seller ledgers and buyer wallets.
 */

type Row = Record<string, unknown>;
const n = (v: unknown) => (v === null || v === undefined ? 0 : Number(v));
const DAY = 24 * 60 * 60 * 1000;
const PAGE = 25;
const nameOf = (u: { email: string; profile?: { fullName: string | null } | null } | null | undefined) => u?.profile?.fullName || u?.email || 'Unknown';
const like = (q: string) => ({ contains: q, mode: 'insensitive' as const });
const csvCell = (v: unknown) => {
  const s = v === null || v === undefined ? '' : String(v);
  if (/^-?\d+(\.\d+)?$/.test(s)) return s; // plain numbers (incl. negatives) are safe
  return /[",\n]/.test(s) || /^[=+\-@]/.test(s) ? `"${s.replace(/"/g, '""').replace(/^([=+\-@])/, "'$1")}"` : s;
};

export const driversQuerySchema = z.object({
  q: z.string().trim().max(80).optional(),
  status: z.enum(['PENDING', 'APPROVED', 'REJECTED', 'SUSPENDED', 'ONLINE']).optional(),
  page: z.coerce.number().int().min(1).max(200).default(1),
});
export const usersQuerySchema = z.object({
  q: z.string().trim().max(80).optional(),
  verified: z.enum(['yes', 'no']).optional(),
  status: z.enum(['ACTIVE', 'SUSPENDED', 'DELETED']).optional(),
  page: z.coerce.number().int().min(1).max(500).default(1),
});
export const buyBoxQuerySchema = z.object({
  q: z.string().trim().max(80).optional(),
  filter: z.enum(['issues', 'stockout', 'spread', 'all']).default('issues'),
  page: z.coerce.number().int().min(1).max(200).default(1),
});
export const daysSchema = z.object({ days: z.coerce.number().int().min(1).max(365).default(30) });
export const emergencySchema = z.object({
  label: z.string().trim().min(2).max(80),
  phone: z.string().trim().regex(/^[+0-9 ()-]{3,20}$/, 'Use digits, spaces and + only'),
  category: z.string().trim().min(2).max(40),
  description: z.string().trim().max(300).nullish(),
  city: z.string().trim().max(60).nullish(),
  isActive: z.boolean().default(true),
});

export const consoleDataService = {
  // ── Logistics ──
  async drivers(f: z.infer<typeof driversQuerySchema>) {
    const since = new Date(Date.now() - 30 * DAY);
    const where: Prisma.DriverProfileWhereInput = {};
    if (f.status === 'ONLINE') where.isOnline = true;
    else if (f.status === 'SUSPENDED') where.user = { status: 'SUSPENDED' };
    else if (f.status) where.kycStatus = f.status;
    if (f.q) where.OR = [{ vehicleReg: like(f.q) }, { user: { OR: [{ email: like(f.q) }, { phone: like(f.q) }, { profile: { fullName: like(f.q) } }] } }];
    const [total, rows, board] = await Promise.all([
      prisma.driverProfile.count({ where }),
      prisma.driverProfile.findMany({
        where, orderBy: [{ isOnline: 'desc' }, { createdAt: 'desc' }], skip: (f.page - 1) * PAGE, take: PAGE,
        include: {
          user: { select: { email: true, phone: true, status: true, profile: { select: { fullName: true } } } },
          city: { select: { name: true } },
          wallet: true,
          jobs: { where: { OR: [{ status: { in: ['CLAIMED', 'IN_TRANSIT', 'RETURNING'] } }, { claimedAt: { gte: since } }] }, select: { status: true, claimedAt: true, pickedUpAt: true, deliveredAt: true, failedAt: true, distanceKm: true } },
        },
      }),
      prisma.deliveryJob.groupBy({ by: ['status'], where: { status: { in: ['AWAITING_STORE', 'OPEN', 'CLAIMED', 'IN_TRANSIT', 'RETURNING'] } }, _count: true }),
    ]);
    const items = rows.map((d) => {
      const recent = d.jobs.filter((j) => j.claimedAt && j.claimedAt >= since);
      const delivered = recent.filter((j) => j.deliveredAt);
      // On time = delivered within 3 min/km + 30 min of pickup (same rule as dispatch)
      const onTime = delivered.filter((j) => j.pickedUpAt && (j.deliveredAt!.getTime() - j.pickedUpAt.getTime()) / 60000 <= n(j.distanceKm) * 3 + 30).length;
      const failed = recent.filter((j) => j.failedAt).length;
      const finished = delivered.length + failed;
      return {
        id: d.id, name: nameOf(d.user), phone: d.user.phone, email: d.user.email, accountStatus: d.user.status,
        kycStatus: d.kycStatus, vehicle: d.vehicleClass, vehicleReg: d.vehicleReg, city: d.city?.name ?? null,
        isOnline: d.isOnline, lastSeen: d.locationUpdatedAt, rating: d.ratingAvg, ratingCount: d.ratingCount, completedJobs: d.completedJobs,
        maxParcelValueUsd: d.maxParcelValueUsd ? n(d.maxParcelValueUsd) : null,
        activeJobs: d.jobs.filter((j) => ['CLAIMED', 'IN_TRANSIT', 'RETURNING'].includes(j.status)).length,
        sla: { jobs30d: recent.length, delivered30d: delivered.length, failed30d: failed, onTimePct: delivered.length ? Math.round((onTime / delivered.length) * 100) : null, successPct: finished ? Math.round((delivered.length / finished) * 100) : null },
        wallet: { floatUsd: n(d.wallet?.availableFloatUsd), collateralUsd: n(d.wallet?.lockedFloatUsd), earningsUsd: n(d.wallet?.withdrawableEarningsUsd) },
      };
    });
    const count = (s: string) => board.find((b) => b.status === s)?._count ?? 0;
    return {
      total, page: f.page, pageSize: PAGE, items,
      jobBoard: { awaitingStore: count('AWAITING_STORE'), open: count('OPEN'), claimed: count('CLAIMED'), inTransit: count('IN_TRANSIT'), returning: count('RETURNING') },
    };
  },

  async driver(id: string) {
    const d = await prisma.driverProfile.findUnique({
      where: { id },
      include: {
        user: { select: { email: true, phone: true, status: true, profile: { select: { fullName: true } } } },
        wallet: true,
        walletEntries: { orderBy: { createdAt: 'desc' }, take: 30 },
        jobs: { orderBy: { createdAt: 'desc' }, take: 20, select: { id: true, reference: true, status: true, claimedAt: true, deliveredAt: true, failedAt: true, failReason: true, driverFeeUsd: true, codAmountUsd: true, shipment: { select: { orderId: true } } } },
      },
    });
    if (!d) throw new NotFoundError('Driver');
    return {
      id: d.id, name: nameOf(d.user), phone: d.user.phone, email: d.user.email, accountStatus: d.user.status, kycStatus: d.kycStatus,
      vehicle: d.vehicleClass, vehicleReg: d.vehicleReg, vehicleDescription: d.vehicleDescription, licenseExpiry: d.licenseExpiry,
      wallet: { floatUsd: n(d.wallet?.availableFloatUsd), collateralUsd: n(d.wallet?.lockedFloatUsd), earningsUsd: n(d.wallet?.withdrawableEarningsUsd) },
      entries: d.walletEntries.map((e) => ({ id: e.id, type: e.type, at: e.createdAt, floatDelta: n(e.availableDeltaUsd), collateralDelta: n(e.lockedDeltaUsd), earningsDelta: n(e.earningsDeltaUsd), memo: e.memo, reference: e.reference })),
      jobs: d.jobs.map((j) => ({ ...j, orderId: j.shipment.orderId, shipment: undefined, driverFeeUsd: n(j.driverFeeUsd), codAmountUsd: n(j.codAmountUsd) })),
    };
  },

  // ── Providers & catalog ──
  /** Everyone waiting for a yes/no from Kuwana */
  async approvals() {
    const [stores, drivers, providers, requests] = await Promise.all([
      prisma.sellerProfile.findMany({ where: { kycStatus: 'PENDING' }, orderBy: { createdAt: 'asc' }, select: { id: true, businessName: true, kycTier: true, phone: true, createdAt: true, city: { select: { name: true } }, _count: { select: { branches: true, offers: true } } } }),
      prisma.driverProfile.findMany({ where: { kycStatus: 'PENDING' }, orderBy: { createdAt: 'asc' }, select: { id: true, vehicleClass: true, vehicleReg: true, createdAt: true, idDocUrl: true, licenseDocUrl: true, selfieUrl: true, user: { select: { email: true, phone: true, profile: { select: { fullName: true } } } } } }),
      prisma.provider.findMany({ where: { approvalStatus: 'PENDING' }, orderBy: { createdAt: 'asc' }, select: { id: true, businessName: true, category: true, createdAt: true } }),
      prisma.productRequest.findMany({ where: { status: 'PENDING' }, orderBy: { createdAt: 'asc' }, take: 50, select: { id: true, title: true, createdAt: true, seller: { select: { businessName: true } } } }),
    ]);
    return {
      stores: stores.map((s) => ({ id: s.id, name: s.businessName, tier: s.kycTier, phone: s.phone, city: s.city?.name ?? null, branches: s._count.branches, offers: s._count.offers, since: s.createdAt })),
      drivers: drivers.map((d) => ({ id: d.id, name: nameOf(d.user), phone: d.user.phone, vehicle: d.vehicleClass, vehicleReg: d.vehicleReg, docs: [d.idDocUrl, d.licenseDocUrl, d.selfieUrl].filter(Boolean).length, since: d.createdAt })),
      providers: providers.map((p) => ({ id: p.id, name: p.businessName, category: p.category, since: p.createdAt })),
      productRequests: requests.map((r) => ({ id: r.id, title: r.title, store: r.seller.businessName, since: r.createdAt })),
    };
  },

  /** Branch readiness: hours, open now, pause, pin check, stock, acceptance record */
  async branches(q?: string) {
    const since = new Date(Date.now() - 30 * DAY);
    const rows = await prisma.storeBranch.findMany({
      where: q ? { OR: [{ name: like(q) }, { code: like(q) }, { seller: { businessName: like(q) } }] } : {},
      orderBy: [{ seller: { businessName: 'asc' } }, { name: 'asc' }], take: 200,
      include: {
        seller: { select: { id: true, businessName: true, kycStatus: true, slaScore: true, ratingAvg: true, payoutHoldAt: true } },
        city: { select: { name: true } }, suburb: { select: { name: true } },
        _count: { select: { offers: { where: { isActive: true } } } },
        offers: { where: { isActive: true, stockQty: { lte: 0 } }, select: { id: true } },
        orderEvents: { where: { createdAt: { gte: since }, type: { in: ['ACCEPTED', 'TIMED_OUT'] } }, select: { type: true, onTime: true } },
      },
    });
    const now = new Date();
    return rows.map((b) => {
      const accepted = b.orderEvents.filter((e) => e.type === 'ACCEPTED');
      const timedOut = b.orderEvents.filter((e) => e.type === 'TIMED_OUT').length;
      const onTime = accepted.filter((e) => e.onTime !== false).length;
      const total = accepted.length + timedOut;
      return {
        id: b.id, code: b.code, name: b.name, store: b.seller.businessName, sellerId: b.seller.id, storeStatus: b.seller.kycStatus,
        city: b.city.name, suburb: b.suburb?.name ?? null, phone: b.phone, isActive: b.isActive, isPaused: b.isPaused,
        openNow: b.isActive && !b.isPaused && isOpenAt(b.operatingHours, now), hours: parseHours(b.operatingHours),
        locationVerified: !!b.locationVerifiedAt, prepMinutes: b.defaultPrepTimeMins, payoutHold: !!b.seller.payoutHoldAt,
        offers: b._count.offers, outOfStock: b.offers.length,
        acceptance30d: { orders: total, onTimePct: total ? Math.round((onTime / total) * 100) : null, timedOut },
        ready: b.isActive && !b.isPaused && !!b.locationVerifiedAt && b.seller.kycStatus === 'APPROVED' && b._count.offers > 0,
      };
    });
  },

  /** How each product's offers compare: winner, spread, stockouts */
  async buyBox(f: z.infer<typeof buyBoxQuerySchema>) {
    const qFilter = f.q ? Prisma.sql`AND (p.title ILIKE ${'%' + f.q + '%'} OR p.sku ILIKE ${'%' + f.q + '%'})` : Prisma.empty;
    const issue =
      f.filter === 'stockout' ? Prisma.sql`HAVING COUNT(*) FILTER (WHERE o.stock_qty > 0) = 0`
      : f.filter === 'spread' ? Prisma.sql`HAVING COUNT(*) > 1 AND MAX(o.price_usd) > MIN(o.price_usd) * 1.25`
      : f.filter === 'issues' ? Prisma.sql`HAVING COUNT(*) FILTER (WHERE o.stock_qty > 0) = 0
          OR (COUNT(*) > 1 AND MAX(o.price_usd) > MIN(o.price_usd) * 1.25)
          OR bool_or(o.is_buy_box_winner AND o.stock_qty <= 0)
          OR (bool_or(o.is_buy_box_winner) AND MIN(o.price_usd) FILTER (WHERE o.stock_qty > 0) < MIN(o.price_usd) FILTER (WHERE o.is_buy_box_winner) * 0.95)
          OR NOT bool_or(o.is_buy_box_winner)`
      : Prisma.empty;
    const base = Prisma.sql`
      FROM products p JOIN offers o ON o.product_id = p.id AND o.is_active
      WHERE p.status = 'ACTIVE' ${qFilter}
      GROUP BY p.id ${issue}`;
    const [countRow, ids] = await Promise.all([
      prisma.$queryRaw<Row[]>`SELECT COUNT(*)::int AS c FROM (SELECT p.id ${base}) t`,
      prisma.$queryRaw<Row[]>`SELECT p.id ${base} ORDER BY MAX(o.updated_at) DESC LIMIT ${PAGE} OFFSET ${(f.page - 1) * PAGE}`,
    ]);
    const products = await prisma.product.findMany({
      where: { id: { in: ids.map((r) => String(r.id)) } },
      select: {
        id: true, title: true, slug: true, sku: true,
        offers: { where: { isActive: true }, orderBy: { priceUsd: 'asc' }, select: { id: true, priceUsd: true, stockQty: true, isBuyBoxWinner: true, fulfilmentType: true, updatedAt: true, seller: { select: { businessName: true } }, storeBranch: { select: { name: true, isPaused: true } } } },
      },
    });
    const order = new Map(ids.map((r, i) => [String(r.id), i]));
    products.sort((a, b) => order.get(a.id)! - order.get(b.id)!);
    return {
      total: n(countRow[0]?.c), page: f.page, pageSize: PAGE,
      items: products.map((p) => {
        const offers = p.offers.map((o) => ({ id: o.id, seller: o.seller.businessName, branch: o.storeBranch?.name ?? null, paused: !!o.storeBranch?.isPaused, priceUsd: n(o.priceUsd), stock: o.stockQty, winner: o.isBuyBoxWinner, fulfilment: o.fulfilmentType, updatedAt: o.updatedAt }));
        const inStock = offers.filter((o) => o.stock > 0);
        const winner = offers.find((o) => o.winner) ?? null;
        const min = offers.length ? Math.min(...offers.map((o) => o.priceUsd)) : 0;
        const max = offers.length ? Math.max(...offers.map((o) => o.priceUsd)) : 0;
        const cheapestInStock = inStock.length ? Math.min(...inStock.map((o) => o.priceUsd)) : null;
        const flags: string[] = [];
        if (!inStock.length) flags.push('STOCKOUT');
        if (offers.length > 1 && max > min * 1.25) flags.push('PRICE_SPREAD');
        if (!winner) flags.push('NO_WINNER');
        else if (winner.stock <= 0) flags.push('WINNER_OUT_OF_STOCK');
        else if (cheapestInStock !== null && cheapestInStock < winner.priceUsd * 0.95) flags.push('WINNER_NOT_CHEAPEST');
        return { id: p.id, title: p.title, slug: p.slug, sku: p.sku, offers, winner, minUsd: min, maxUsd: max, spreadPct: min ? Math.round(((max - min) / min) * 100) : 0, inStockOffers: inStock.length, flags };
      }),
    };
  },

  // ── Users & emergency ──
  async users(f: z.infer<typeof usersQuerySchema>) {
    const where: Prisma.UserWhereInput = { role: 'USER' };
    if (f.verified) where.phoneVerified = f.verified === 'yes';
    if (f.status) where.status = f.status;
    if (f.q) where.OR = [{ email: like(f.q) }, { phone: like(f.q) }, { profile: { fullName: like(f.q) } }];
    const [total, rows, counts] = await Promise.all([
      prisma.user.count({ where }),
      prisma.user.findMany({
        where, orderBy: { createdAt: 'desc' }, skip: (f.page - 1) * PAGE, take: PAGE,
        select: { id: true, email: true, phone: true, phoneVerified: true, status: true, codTrustScore: true, createdAt: true, profile: { select: { fullName: true, city: true } }, wallet: { select: { balanceUsd: true } }, _count: { select: { marketOrders: true } } },
      }),
      prisma.user.groupBy({ by: ['phoneVerified'], where: { role: 'USER', status: 'ACTIVE' }, _count: true }),
    ]);
    return {
      total, page: f.page, pageSize: PAGE,
      verifiedCount: counts.find((c) => c.phoneVerified)?._count ?? 0,
      unverifiedCount: counts.find((c) => !c.phoneVerified)?._count ?? 0,
      items: rows.map((u) => ({
        id: u.id, name: nameOf(u), email: u.email, phone: u.phone, phoneVerified: u.phoneVerified, status: u.status,
        codTrustScore: u.codTrustScore, city: u.profile?.city ?? null, joined: u.createdAt, orders: u._count.marketOrders, walletUsd: n(u.wallet?.balanceUsd),
      })),
    };
  },

  async emergencyContacts() {
    const rows = await prisma.emergencyContact.findMany({ orderBy: [{ category: 'asc' }, { label: 'asc' }] });
    const verifiers = await prisma.user.findMany({ where: { id: { in: rows.map((r) => r.verifiedBy).filter((x): x is string => !!x) } }, select: { id: true, email: true, profile: { select: { fullName: true } } } });
    const stale = Date.now() - 90 * DAY;
    return rows.map((r) => ({
      ...r,
      verifiedByName: r.verifiedBy ? nameOf(verifiers.find((v) => v.id === r.verifiedBy)) : null,
      needsCheck: !r.verifiedAt || r.verifiedAt.getTime() < stale,
    }));
  },

  async saveEmergencyContact(id: string | null, dto: z.infer<typeof emergencySchema>) {
    const data = { ...dto, description: dto.description ?? null, city: dto.city ?? null, verifiedAt: null, verifiedBy: null };
    if (id) {
      const existing = await prisma.emergencyContact.findUnique({ where: { id } });
      if (!existing) throw new NotFoundError('Contact');
      // A changed number has to be checked again
      const keepCheck = existing.phone === dto.phone ? { verifiedAt: existing.verifiedAt, verifiedBy: existing.verifiedBy } : {};
      return prisma.emergencyContact.update({ where: { id }, data: { ...data, ...keepCheck } });
    }
    return prisma.emergencyContact.create({ data });
  },

  async verifyEmergencyContact(id: string, adminId: string) {
    return prisma.emergencyContact.update({ where: { id }, data: { verifiedAt: new Date(), verifiedBy: adminId } });
  },

  // ── Payments & ledger ──
  /** Gateway health: success rates, stuck and failed payments */
  async payments(days: number) {
    const since = new Date(Date.now() - days * DAY);
    const [byGateway, stuck, failures, cod] = await Promise.all([
      prisma.$queryRaw<Row[]>`
        SELECT gateway::text AS gateway, method::text AS method, COUNT(*)::int AS total,
               COUNT(*) FILTER (WHERE status = 'SUCCEEDED')::int AS succeeded,
               COUNT(*) FILTER (WHERE status = 'FAILED')::int AS failed,
               COUNT(*) FILTER (WHERE status IN ('PENDING','PROCESSING'))::int AS pending,
               COUNT(*) FILTER (WHERE status = 'REFUNDED')::int AS refunded,
               COALESCE(SUM(amount) FILTER (WHERE status = 'SUCCEEDED' AND currency = 'USD'), 0) AS usd,
               COALESCE(SUM(amount) FILTER (WHERE status = 'SUCCEEDED' AND currency = 'ZWG'), 0) AS zwg,
               MAX(created_at) FILTER (WHERE status = 'SUCCEEDED') AS last_success
        FROM payments WHERE created_at >= ${since} GROUP BY 1, 2 ORDER BY total DESC`,
      prisma.payment.findMany({ where: { status: { in: ['PENDING', 'PROCESSING'] }, createdAt: { lt: new Date(Date.now() - 30 * 60 * 1000), gte: since } }, orderBy: { createdAt: 'asc' }, take: 50 }),
      prisma.payment.findMany({ where: { status: 'FAILED', createdAt: { gte: since } }, orderBy: { createdAt: 'desc' }, take: 50 }),
      prisma.codRemittance.groupBy({ by: ['status', 'currency'], _count: true, _sum: { collectedAmount: true } }),
    ]);
    const orderRefs = await prisma.marketOrder.findMany({ where: { id: { in: [...stuck, ...failures].map((p) => p.checkoutRef) } }, select: { id: true, reference: true } });
    const refOf = (id: string) => orderRefs.find((o) => o.id === id)?.reference ?? null;
    const dto = (p: (typeof stuck)[number]) => ({
      id: p.id, gateway: p.gateway, method: p.method, status: p.status, amount: n(p.amount), currency: p.currency, purpose: p.purpose,
      gatewayRef: p.gatewayRef, failureCode: p.failureCode, createdAt: p.createdAt, orderId: p.purpose === 'MARKET_ORDER' ? p.checkoutRef : null, orderRef: refOf(p.checkoutRef),
    });
    return {
      days,
      gateways: byGateway.map((g) => {
        const done = n(g.succeeded) + n(g.failed);
        return {
          gateway: String(g.gateway), method: String(g.method), total: n(g.total), succeeded: n(g.succeeded), failed: n(g.failed), pending: n(g.pending), refunded: n(g.refunded),
          successPct: done ? Math.round((n(g.succeeded) / done) * 100) : null, usd: n(g.usd), zwg: n(g.zwg), lastSuccessAt: g.last_success ?? null,
        };
      }),
      stuck: stuck.map(dto),
      failures: failures.map(dto),
      cod: cod.map((c) => ({ status: c.status, currency: c.currency, count: c._count, amount: n(c._sum.collectedAmount) })),
    };
  },

  /** Per-store balances with a payout reconciliation check */
  async sellerLedger(q?: string) {
    const sellers = await prisma.sellerProfile.findMany({
      where: { ...(q ? { businessName: like(q) } : {}), OR: [{ ledgerEntries: { some: {} } }, { payouts: { some: {} } }] },
      orderBy: { businessName: 'asc' }, take: 100,
      select: { id: true, businessName: true, isFirstParty: true, payoutHoldAt: true, payoutHoldReason: true, payouts: { orderBy: { createdAt: 'desc' }, take: 1, select: { createdAt: true, status: true, amountUsd: true } } },
    });
    const ids = sellers.map((s) => s.id);
    // Ledger payout entries vs the payouts table: they must match
    const [ledgerPayouts, tablePayouts] = await Promise.all([
      prisma.ledgerEntry.groupBy({ by: ['sellerId'], where: { sellerId: { in: ids }, type: 'PAYOUT' }, _sum: { sellerNetUsd: true } }),
      prisma.payout.groupBy({ by: ['sellerId'], where: { sellerId: { in: ids }, status: { in: ['REQUESTED', 'APPROVED', 'PAID'] } }, _sum: { amountUsd: true } }),
    ]);
    const rows = [];
    for (const s of sellers) {
      const b = await sellerBalances(s.id);
      const inLedger = -n(ledgerPayouts.find((l) => l.sellerId === s.id)?._sum.sellerNetUsd);
      const inTable = n(tablePayouts.find((t) => t.sellerId === s.id)?._sum.amountUsd);
      rows.push({
        id: s.id, name: s.businessName, firstParty: s.isFirstParty, onHold: !!s.payoutHoldAt, holdReason: s.payoutHoldReason,
        salesUsd: b.lifetime.salesUsd.toNumber(), commissionUsd: b.lifetime.commissionUsd.toNumber(), feesUsd: b.lifetime.fulfilmentFeesUsd.toNumber(),
        netUsd: b.lifetime.netUsd.toNumber(), paidOutUsd: b.lifetime.paidOutUsd.toNumber(), inPayoutUsd: b.inPayoutUsd.toNumber(),
        availableUsd: b.availableUsd.toNumber(), pendingUsd: b.pendingUsd.toNumber(), heldUsd: b.heldUsd.toNumber(),
        lastPayout: s.payouts[0] ? { at: s.payouts[0].createdAt, status: s.payouts[0].status, amountUsd: n(s.payouts[0].amountUsd) } : null,
        reconciled: Math.abs(inLedger - inTable) < 0.01, payoutDifferenceUsd: Math.round((inLedger - inTable) * 100) / 100,
      });
    }
    return rows;
  },

  /** CSV statement for one store */
  async sellerStatement(sellerId: string, days: number) {
    const seller = await prisma.sellerProfile.findUnique({ where: { id: sellerId }, select: { businessName: true, slug: true } });
    if (!seller) throw new NotFoundError('Store');
    const since = new Date(Date.now() - days * DAY);
    const entries = await prisma.ledgerEntry.findMany({
      where: { sellerId, createdAt: { gte: since } }, orderBy: { createdAt: 'asc' },
      select: { createdAt: true, type: true, grossUsd: true, commissionUsd: true, fulfilmentFeeUsd: true, sellerNetUsd: true, memo: true, currency: true, grossTx: true, order: { select: { reference: true } } },
    });
    const header = ['Date', 'Type', 'Order', 'Currency', 'Gross (tx currency)', 'Gross USD', 'Commission USD', 'Fulfilment fee USD', 'Store net USD', 'Memo'];
    let running = 0;
    const lines = entries.map((e) => {
      running += n(e.sellerNetUsd);
      return [e.createdAt.toISOString(), e.type, e.order?.reference ?? '', e.currency, n(e.grossTx).toFixed(2), n(e.grossUsd).toFixed(2), n(e.commissionUsd).toFixed(2), n(e.fulfilmentFeeUsd).toFixed(2), n(e.sellerNetUsd).toFixed(2), e.memo ?? ''].map(csvCell).join(',');
    });
    lines.push(['', 'TOTAL', '', '', '', '', '', '', running.toFixed(2), `${entries.length} entries since ${since.toISOString().slice(0, 10)}`].map(csvCell).join(','));
    return { filename: `kuwana-statement-${seller.slug}-${new Date().toISOString().slice(0, 10)}.csv`, csv: [header.join(','), ...lines].join('\n') };
  },

  /** Buyer store credit: what was issued, used and is still owed */
  async wallets(days: number, page: number) {
    const since = new Date(Date.now() - days * DAY);
    const where: Prisma.LedgerEntryWhereInput = { userId: { not: null }, walletDeltaUsd: { not: 0 }, createdAt: { gte: since } };
    const [total, rows, issued, used, outstanding, holders] = await Promise.all([
      prisma.ledgerEntry.count({ where }),
      prisma.ledgerEntry.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (page - 1) * 40, take: 40, select: { id: true, type: true, walletDeltaUsd: true, memo: true, createdAt: true, order: { select: { id: true, reference: true } }, user: { select: { id: true, email: true, profile: { select: { fullName: true } } } } } }),
      prisma.ledgerEntry.aggregate({ where: { ...where, walletDeltaUsd: { gt: 0 } }, _sum: { walletDeltaUsd: true } }),
      prisma.ledgerEntry.aggregate({ where: { ...where, walletDeltaUsd: { lt: 0 } }, _sum: { walletDeltaUsd: true } }),
      prisma.wallet.aggregate({ _sum: { balanceUsd: true } }),
      prisma.wallet.count({ where: { balanceUsd: { gt: 0 } } }),
    ]);
    return {
      days, total, page, pageSize: 40,
      totals: { issuedUsd: n(issued._sum.walletDeltaUsd), usedUsd: -n(used._sum.walletDeltaUsd), outstandingUsd: n(outstanding._sum.balanceUsd), holders },
      items: rows.map((r) => ({ id: r.id, type: r.type, deltaUsd: n(r.walletDeltaUsd), memo: r.memo, at: r.createdAt, orderId: r.order?.id ?? null, orderRef: r.order?.reference ?? null, user: r.user ? { id: r.user.id, name: nameOf(r.user) } : null })),
    };
  },

  /** Refunds on returns and cancellations, and which still need paying by hand */
  async refunds(days: number) {
    const since = new Date(Date.now() - days * DAY);
    const rows = await prisma.returnRequest.findMany({
      where: { OR: [{ resolvedAt: { gte: since } }, { status: { in: ['APPROVED', 'DROPPED_OFF', 'RECEIVED'] } }] },
      orderBy: { createdAt: 'desc' }, take: 100,
      select: { id: true, reference: true, status: true, reason: true, refundUsd: true, refundDestination: true, refundManual: true, manualRefundRef: true, manualRefundPaidAt: true, refundPaidBy: true, createdAt: true, resolvedAt: true, order: { select: { id: true, reference: true, paymentMethod: true } }, user: { select: { email: true, profile: { select: { fullName: true } } } } },
    });
    return rows.map((r) => ({
      id: r.id, reference: r.reference, status: r.status, reason: r.reason, refundUsd: r.refundUsd ? n(r.refundUsd) : null, destination: r.refundDestination,
      manual: r.refundManual, manualPaid: !!r.manualRefundPaidAt, manualRef: r.manualRefundRef, paidBy: r.refundPaidBy, createdAt: r.createdAt, resolvedAt: r.resolvedAt,
      orderId: r.order.id, orderRef: r.order.reference, paymentMethod: r.order.paymentMethod, buyer: nameOf(r.user),
    }));
  },
};
