import bcrypt from 'bcryptjs';
import IORedis from 'ioredis';
import { AdminScope, MarketOrderStatus, PaymentMethod, Prisma } from '@prisma/client';
import { z } from 'zod';
import prisma from '../../lib/prisma';
import { env, redisConnection } from '../../config/env';
import { jobsMode } from '../../lib/jobs';
import { ADMIN_SCOPES, permissions } from '../../lib/admin-scopes';
import { sendPushToUsers } from '../../lib/push';
import { forgetAccountStatus } from '../../middleware/auth.middleware';
import { BadRequestError, ConflictError, NotFoundError } from '../../middleware/error.middleware';
import { currencyService } from '../currency/currency.service';
import { dispatchService } from '../control/dispatch.service';
import { storeOrdersService } from '../store/store-orders.service';

/**
 * Admin console: the command centre (KPIs, exceptions, map, trends), global search,
 * the order inspector, SLA queues, the audit trail and the admin team.
 */

type Row = Record<string, unknown>;
const n = (v: unknown) => (v === null || v === undefined ? 0 : Number(v));
const DAY = 24 * 60 * 60 * 1000;
const PAGE = 25;
const nameOf = (u: { email: string; profile?: { fullName: string | null } | null } | null | undefined) => u?.profile?.fullName || u?.email || 'Unknown';

/** Midnight today in Harare (UTC+2, no DST) */
function startOfToday(now = new Date()) {
  const h = new Date(now.getTime() + 2 * 60 * 60 * 1000);
  h.setUTCHours(0, 0, 0, 0);
  return new Date(h.getTime() - 2 * 60 * 60 * 1000);
}

const PREPAID: PaymentMethod[] = ['ECOCASH', 'ONEMONEY', 'CARD', 'INNBUCKS', 'ZIMSWITCH', 'WALLET'];
const OPEN_JOB = ['AWAITING_STORE', 'OPEN', 'CLAIMED', 'IN_TRANSIT', 'RETURNING'] as const;

// ── Schemas ──
export const ordersQuerySchema = z.object({
  q: z.string().trim().max(80).optional(),
  status: z.nativeEnum(MarketOrderStatus).optional(),
  payment: z.enum(['PREPAID', 'COD', ...Object.values(PaymentMethod)] as [string, ...string[]]).optional(),
  branchId: z.string().uuid().optional(),
  cityId: z.string().uuid().optional(),
  suburb: z.string().trim().max(60).optional(),
  risk: z.enum(['BREACHED', 'AT_RISK', 'ANY']).optional(),
  page: z.coerce.number().int().min(1).max(500).default(1),
});
export const cancelOrderSchema = z.object({ reason: z.string().trim().min(5).max(300).optional() });
export const auditQuerySchema = z.object({
  q: z.string().trim().max(80).optional(),
  action: z.string().trim().max(60).optional(),
  actorId: z.string().uuid().optional(),
  targetType: z.string().trim().max(60).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  page: z.coerce.number().int().min(1).max(1000).default(1),
});
const scopesField = z.array(z.enum(ADMIN_SCOPES as [AdminScope, ...AdminScope[]])).max(5);
export const teamCreateSchema = z.object({
  email: z.string().trim().toLowerCase().email(),
  fullName: z.string().trim().min(2).max(100),
  password: z.string().min(10).max(100),
  scopes: scopesField,
});
export const teamUpdateSchema = z.object({ scopes: scopesField, active: z.boolean().optional() });

/** SLA risk of a parcel waiting for the store to accept */
function acceptRisk(acceptBy: Date | null, acceptedAt: Date | null, now: Date): 'BREACHED' | 'AT_RISK' | null {
  if (!acceptBy || acceptedAt) return null;
  const left = acceptBy.getTime() - now.getTime();
  if (left < 0) return 'BREACHED';
  return left < 5 * 60 * 1000 ? 'AT_RISK' : null;
}

export const consoleService = {
  async me(userId: string, scopes: string[]) {
    const u = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { id: true, email: true, role: true, profile: { select: { fullName: true, avatarUrl: true } } } });
    return { id: u.id, email: u.email, name: nameOf(u), avatarUrl: u.profile?.avatarUrl ?? null, role: u.role, scopes, can: permissions(scopes) };
  },

  /** API, database and Redis status for the top bar */
  async health() {
    const t0 = Date.now();
    let db: { ok: boolean; ms: number | null } = { ok: true, ms: null };
    try {
      await prisma.$queryRaw`SELECT 1`;
      db = { ok: true, ms: Date.now() - t0 };
    } catch {
      db = { ok: false, ms: null };
    }
    const mode = jobsMode();
    let redis: { ok: boolean; ms: number | null; used: boolean } = { ok: true, ms: null, used: mode === 'bullmq' };
    if (mode === 'bullmq') {
      const client = new IORedis({ ...redisConnection, lazyConnect: true, connectTimeout: 2000, maxRetriesPerRequest: 0, enableOfflineQueue: false });
      const t1 = Date.now();
      try {
        await client.connect();
        await client.ping();
        redis = { ok: true, ms: Date.now() - t1, used: true };
      } catch {
        redis = { ok: false, ms: null, used: true };
      } finally {
        client.disconnect();
      }
    }
    const rate = await currencyService.getUsdToZwg();
    return {
      environment: env.NODE_ENV,
      demoMode: env.DEMO_MODE,
      api: { ok: true, uptimeSeconds: Math.round(process.uptime()) },
      db,
      redis,
      jobs: mode,
      rate: rate ? { zwgPerUsd: rate.rate.toNumber(), since: rate.effectiveFrom } : null,
      ok: db.ok && redis.ok,
    };
  },

  /** One box for order refs, parcel refs, people, stores, drivers and payment references */
  async search(qRaw: string) {
    const q = qRaw.trim();
    if (q.length < 2) return { results: [] };
    const like = { contains: q, mode: 'insensitive' as const };
    const isUuid = /^[0-9a-f-]{36}$/i.test(q);
    const [orders, parcels, jobs, users, stores, drivers, payments, payouts, withdrawals, returns] = await Promise.all([
      prisma.marketOrder.findMany({ where: { OR: [{ reference: like }, ...(isUuid ? [{ id: q }] : []), { recipientPhone: like }] }, take: 6, orderBy: { createdAt: 'desc' }, select: { id: true, reference: true, status: true, totalUsd: true, recipientName: true } }),
      prisma.shipment.findMany({ where: { OR: [{ reference: like }, { trackingNumber: like }] }, take: 5, select: { id: true, reference: true, status: true, orderId: true } }),
      prisma.deliveryJob.findMany({ where: { reference: like }, take: 4, select: { id: true, reference: true, status: true, shipment: { select: { orderId: true } } } }),
      prisma.user.findMany({ where: { role: { in: ['USER', 'ADMIN', 'PROVIDER'] }, OR: [{ email: like }, { phone: like }, { profile: { fullName: like } }] }, take: 6, select: { id: true, email: true, phone: true, role: true, profile: { select: { fullName: true } } } }),
      prisma.sellerProfile.findMany({ where: { OR: [{ businessName: like }, { slug: like }, { branches: { some: { OR: [{ name: like }, { code: like }] } } }] }, take: 5, select: { id: true, businessName: true, kycStatus: true, slug: true } }),
      prisma.driverProfile.findMany({ where: { OR: [{ vehicleReg: like }, { user: { OR: [{ email: like }, { phone: like }, { profile: { fullName: like } }] } }] }, take: 5, select: { id: true, vehicleReg: true, kycStatus: true, user: { select: { email: true, profile: { select: { fullName: true } } } } } }),
      prisma.payment.findMany({ where: { OR: [{ gatewayRef: like }, { checkoutRef: like }] }, take: 5, orderBy: { createdAt: 'desc' }, select: { id: true, gateway: true, method: true, status: true, amount: true, currency: true, checkoutRef: true, purpose: true } }),
      prisma.payout.findMany({ where: { OR: [{ reference: like }, { externalRef: like }] }, take: 4, select: { id: true, reference: true, status: true, seller: { select: { businessName: true } } } }),
      prisma.walletWithdrawal.findMany({ where: { OR: [{ reference: like }, { externalRef: like }] }, take: 3, select: { id: true, reference: true, status: true } }),
      prisma.returnRequest.findMany({ where: { reference: like }, take: 3, select: { id: true, reference: true, status: true, orderId: true } }),
    ]);
    const results = [
      ...orders.map((o) => ({ type: 'order', id: o.id, orderId: o.id, title: `Order ${o.reference}`, subtitle: `${o.recipientName} · ${o.status.toLowerCase().replace(/_/g, ' ')} · $${o.totalUsd.toFixed(2)}` })),
      ...parcels.map((s) => ({ type: 'parcel', id: s.id, orderId: s.orderId, title: `Parcel ${s.reference}`, subtitle: s.status.toLowerCase().replace(/_/g, ' ') })),
      ...jobs.map((j) => ({ type: 'job', id: j.id, orderId: j.shipment.orderId, title: `Delivery job ${j.reference}`, subtitle: j.status.toLowerCase().replace(/_/g, ' ') })),
      ...users.map((u) => ({ type: 'user', id: u.id, title: nameOf(u), subtitle: [u.email, u.phone, u.role !== 'USER' ? u.role.toLowerCase() : null].filter(Boolean).join(' · ') })),
      ...stores.map((s) => ({ type: 'store', id: s.id, slug: s.slug, title: s.businessName, subtitle: `Store · ${s.kycStatus.toLowerCase()}` })),
      ...drivers.map((d) => ({ type: 'driver', id: d.id, title: nameOf(d.user), subtitle: `Driver · ${d.vehicleReg ?? 'no plate'} · ${d.kycStatus.toLowerCase()}` })),
      ...payments.map((p) => ({ type: 'payment', id: p.id, orderId: p.purpose === 'MARKET_ORDER' ? p.checkoutRef : undefined, title: `${p.gateway} ${p.method} payment`, subtitle: `${p.status.toLowerCase()} · ${p.currency} ${Number(p.amount).toFixed(2)}` })),
      ...payouts.map((p) => ({ type: 'payout', id: p.id, title: `Payout ${p.reference}`, subtitle: `${p.seller.businessName} · ${p.status.toLowerCase()}` })),
      ...withdrawals.map((w) => ({ type: 'withdrawal', id: w.id, title: `Wallet withdrawal ${w.reference}`, subtitle: w.status.toLowerCase() })),
      ...returns.map((r) => ({ type: 'return', id: r.id, orderId: r.orderId, title: `Return ${r.reference}`, subtitle: r.status.toLowerCase().replace(/_/g, ' ') })),
    ];
    return { results };
  },

  /** KPI strip, exception queue and trends for the overview */
  async overview(days: number, now = new Date()) {
    const today = startOfToday(now);
    const since = new Date(today.getTime() - (days - 1) * DAY);
    const [todayAgg, rangeAgg, inTransit, pendingStores, pendingDrivers, pendingRequests, board, failed, manualRefunds, openDisputes, stuckPayments, daily, split, speed, rate] = await Promise.all([
      prisma.marketOrder.aggregate({ where: { confirmedAt: { gte: today }, status: { not: 'CANCELLED' } }, _count: true, _sum: { totalUsd: true } }),
      prisma.marketOrder.aggregate({ where: { confirmedAt: { gte: since }, status: { not: 'CANCELLED' } }, _count: true, _sum: { totalUsd: true } }),
      prisma.deliveryJob.count({ where: { status: { in: ['CLAIMED', 'IN_TRANSIT'] } } }),
      prisma.sellerProfile.count({ where: { kycStatus: 'PENDING' } }),
      prisma.driverProfile.count({ where: { kycStatus: 'PENDING' } }),
      prisma.productRequest.count({ where: { status: 'PENDING' } }),
      dispatchService.board(now),
      prisma.deliveryJob.findMany({
        where: { status: 'RETURNING' }, orderBy: { failedAt: 'asc' }, take: 20,
        select: { id: true, reference: true, failedAt: true, failReason: true, shipment: { select: { id: true, orderId: true, reference: true } }, pickupBranch: { select: { name: true, seller: { select: { businessName: true } } } }, driver: { select: { user: { select: { email: true, profile: { select: { fullName: true } } } } } } },
      }),
      prisma.returnRequest.findMany({ where: { refundManual: true, manualRefundPaidAt: null, status: 'REFUNDED' }, take: 20, orderBy: { resolvedAt: 'asc' }, select: { id: true, reference: true, orderId: true, refundUsd: true, resolvedAt: true } }),
      prisma.returnRequest.count({ where: { status: { in: ['APPROVED', 'DROPPED_OFF', 'RECEIVED'] } } }),
      prisma.payment.findMany({ where: { purpose: 'MARKET_ORDER', status: { in: ['PENDING', 'PROCESSING'] }, createdAt: { lt: new Date(now.getTime() - 30 * 60 * 1000), gt: new Date(now.getTime() - 2 * DAY) } }, take: 10, orderBy: { createdAt: 'asc' }, select: { id: true, checkoutRef: true, gateway: true, method: true, amount: true, currency: true, createdAt: true } }),
      prisma.$queryRaw<Row[]>`
        SELECT to_char(date_trunc('day', o.confirmed_at AT TIME ZONE 'Africa/Harare'), 'YYYY-MM-DD') AS day,
               COUNT(*)::int AS orders, COALESCE(SUM(o.total_usd),0) AS gmv
        FROM market_orders o WHERE o.confirmed_at >= ${since} AND o.status <> 'CANCELLED' GROUP BY 1 ORDER BY 1`,
      prisma.$queryRaw<Row[]>`
        SELECT o.payment_method::text AS method, COUNT(*)::int AS orders, COALESCE(SUM(o.total_usd),0) AS gmv
        FROM market_orders o WHERE o.confirmed_at >= ${since} AND o.status <> 'CANCELLED' GROUP BY 1 ORDER BY 3 DESC`,
      prisma.$queryRaw<Row[]>`
        SELECT to_char(date_trunc('day', s.delivered_at AT TIME ZONE 'Africa/Harare'), 'YYYY-MM-DD') AS day,
               AVG(EXTRACT(EPOCH FROM (s.delivered_at - o.confirmed_at)) / 60)::float AS minutes, COUNT(*)::int AS parcels
        FROM shipments s JOIN market_orders o ON o.id = s.order_id
        WHERE s.delivered_at >= ${since} AND o.confirmed_at IS NOT NULL GROUP BY 1 ORDER BY 1`,
      currencyService.getUsdToZwg(),
    ]);

    // Exceptions, worst first
    const sev = (m: number, warnAt: number, badAt: number) => (m >= badAt ? 'high' : m >= warnAt ? 'medium' : 'low');
    const DELAY_KIND: Record<string, string> = {
      STORE_NOT_ACCEPTED: 'ACCEPT_TIMEOUT', STORE_NOT_PACKED: 'NOT_PACKED', NO_DRIVER: 'NO_DRIVER',
      PICKUP_LATE: 'STALLED_PICKUP', DELIVERY_LATE: 'DELIVERY_LATE', RETURN_LATE: 'RETURN_LATE',
    };
    const LABEL: Record<string, string> = {
      STORE_NOT_ACCEPTED: 'Store hasn’t accepted', STORE_NOT_PACKED: 'Store hasn’t packed', NO_DRIVER: 'No driver yet',
      PICKUP_LATE: 'Driver late to collect', DELIVERY_LATE: 'Delivery running late', RETURN_LATE: 'Return not back at the store',
    };
    const exceptions = [
      ...board.late.map((l) => ({
        kind: DELAY_KIND[l.reason] ?? l.reason, id: l.shipmentId, shipmentId: l.shipmentId, orderId: l.order.id,
        title: `${LABEL[l.reason] ?? l.reason} · ${l.reference}`,
        detail: [l.store?.name, l.driver?.name ? `driver ${l.driver.name}` : null].filter(Boolean).join(' · '),
        minutes: l.minutesLate, severity: sev(l.minutesLate, 10, 30),
      })),
      ...failed.map((j) => {
        const m = j.failedAt ? Math.round((now.getTime() - j.failedAt.getTime()) / 60000) : 0;
        return {
          kind: 'FAILED_DELIVERY', id: j.id, shipmentId: j.shipment.id, orderId: j.shipment.orderId,
          title: `Failed delivery, coming back · ${j.shipment.reference}`,
          detail: `${nameOf(j.driver?.user)} → ${j.pickupBranch.seller.businessName} · ${j.pickupBranch.name}${j.failReason ? ` · ${j.failReason.toLowerCase().replace(/_/g, ' ')}` : ''}`,
          minutes: m, severity: sev(m, 60, 120),
        };
      }),
      ...manualRefunds.map((r) => {
        const m = r.resolvedAt ? Math.round((now.getTime() - r.resolvedAt.getTime()) / 60000) : 0;
        return { kind: 'REFUND_PENDING', id: r.id, shipmentId: null, orderId: r.orderId, title: `Refund to pay by hand · ${r.reference}`, detail: `$${n(r.refundUsd).toFixed(2)}`, minutes: m, severity: sev(m, 24 * 60, 48 * 60) };
      }),
      ...stuckPayments.map((p) => {
        const m = Math.round((now.getTime() - p.createdAt.getTime()) / 60000);
        return { kind: 'PAYMENT_STUCK', id: p.id, shipmentId: null, orderId: p.checkoutRef, title: `Payment still pending · ${p.gateway} ${p.method}`, detail: `${p.currency} ${Number(p.amount).toFixed(2)}`, minutes: m, severity: sev(m, 60, 240) };
      }),
    ].sort((a, b) => ({ high: 0, medium: 1, low: 2 }[a.severity]! - { high: 0, medium: 1, low: 2 }[b.severity]!) || b.minutes - a.minutes);

    // Fill missing days so charts have a continuous axis
    const dayKeys: string[] = [];
    for (let i = 0; i < days; i++) dayKeys.push(new Date(since.getTime() + i * DAY + 2 * 60 * 60 * 1000).toISOString().slice(0, 10));
    const byDay = new Map(daily.map((d) => [String(d.day), d]));
    const speedByDay = new Map(speed.map((d) => [String(d.day), d]));
    const breaches = board.late.length;

    return {
      generatedAt: now,
      days,
      rate: rate ? rate.rate.toNumber() : null,
      kpis: {
        ordersToday: todayAgg._count,
        gmvTodayUsd: n(todayAgg._sum.totalUsd),
        ordersRange: rangeAgg._count,
        gmvRangeUsd: n(rangeAgg._sum.totalUsd),
        inTransit,
        pendingApprovals: pendingStores + pendingDrivers + pendingRequests,
        approvals: { stores: pendingStores, drivers: pendingDrivers, productRequests: pendingRequests },
        slaBreaches: breaches,
        openDisputes,
      },
      live: board.live,
      exceptions,
      trends: {
        daily: dayKeys.map((day) => ({
          day,
          orders: n(byDay.get(day)?.orders),
          gmvUsd: n(byDay.get(day)?.gmv),
          avgFulfilMinutes: speedByDay.has(day) ? Math.round(n(speedByDay.get(day)!.minutes)) : null,
        })),
        paymentSplit: split.map((s) => ({ method: String(s.method), orders: n(s.orders), gmvUsd: n(s.gmv) })),
      },
    };
  },

  /** Stores, drivers, suburbs and live jobs for the map */
  async map(cityId?: string) {
    const city = cityId ? await prisma.city.findUnique({ where: { id: cityId } }) : await prisma.city.findFirst({ where: { slug: 'harare' } }) ?? await prisma.city.findFirst({ where: { isActive: true }, orderBy: { sortOrder: 'asc' } });
    const [branches, drivers, suburbs, jobs, cities] = await Promise.all([
      prisma.storeBranch.findMany({
        where: { isActive: true, ...(city ? { cityId: city.id } : {}) },
        select: { id: true, name: true, lat: true, lng: true, isPaused: true, operatingHours: true, seller: { select: { businessName: true } }, _count: { select: { shipments: { where: { status: 'PROCESSING' } } } } },
      }),
      prisma.driverProfile.findMany({
        where: { kycStatus: 'APPROVED', lat: { not: null }, ...(city ? { cityId: city.id } : {}), OR: [{ isOnline: true }, { jobs: { some: { status: { in: ['CLAIMED', 'IN_TRANSIT', 'RETURNING'] } } } }] },
        select: { id: true, lat: true, lng: true, isOnline: true, vehicleClass: true, locationUpdatedAt: true, user: { select: { email: true, profile: { select: { fullName: true } } } }, jobs: { where: { status: { in: ['CLAIMED', 'IN_TRANSIT', 'RETURNING'] } }, select: { id: true } } },
      }),
      prisma.suburb.findMany({ where: { isActive: true, lat: { not: null }, ...(city ? { cityId: city.id } : {}) }, select: { id: true, name: true, lat: true, lng: true, zone: { select: { code: true, name: true } } } }),
      prisma.deliveryJob.findMany({
        where: { status: { in: [...OPEN_JOB] }, ...(city ? { pickupBranch: { cityId: city.id } } : {}) },
        select: { id: true, reference: true, status: true, dropoffLat: true, dropoffLng: true, distanceKm: true, claimedAt: true, pickedUpAt: true, broadcastAt: true, createdAt: true, shipment: { select: { orderId: true, etaMinutes: true } }, pickupBranch: { select: { lat: true, lng: true, name: true } } },
      }),
      prisma.city.findMany({ where: { isActive: true }, select: { id: true, name: true }, orderBy: { sortOrder: 'asc' } }),
    ]);
    const { isOpenAt } = await import('../../lib/opening-hours');
    const now = new Date();
    return {
      city: city ? { id: city.id, name: city.name, lat: city.lat, lng: city.lng } : null,
      cities,
      stores: branches.map((b) => ({ id: b.id, name: `${b.seller.businessName} · ${b.name}`, lat: b.lat, lng: b.lng, isPaused: b.isPaused, open: !b.isPaused && isOpenAt(b.operatingHours, now), waiting: b._count.shipments })),
      drivers: drivers.map((d) => ({ id: d.id, name: nameOf(d.user), lat: d.lat!, lng: d.lng!, vehicle: d.vehicleClass, busy: d.jobs.length > 0, online: d.isOnline, lastSeen: d.locationUpdatedAt })),
      suburbs: suburbs.map((s) => ({ id: s.id, name: s.name, lat: s.lat!, lng: s.lng!, zone: s.zone?.code ?? null })),
      jobs: jobs.map((j) => {
        const started = j.pickedUpAt ?? j.claimedAt ?? j.broadcastAt ?? j.createdAt;
        const eta = j.shipment.etaMinutes ?? Math.round(n(j.distanceKm) * 3 + 10);
        return {
          id: j.id, reference: j.reference, status: j.status, orderId: j.shipment.orderId,
          from: { lat: j.pickupBranch.lat, lng: j.pickupBranch.lng, name: j.pickupBranch.name },
          to: j.dropoffLat != null && j.dropoffLng != null ? { lat: j.dropoffLat, lng: j.dropoffLng } : null,
          minutesSoFar: Math.round((now.getTime() - started.getTime()) / 60000),
          etaMinutes: eta,
        };
      }),
    };
  },

  /** Master order explorer (server-side filters + pagination) */
  async orders(f: z.infer<typeof ordersQuerySchema>, now = new Date()) {
    const where: Prisma.MarketOrderWhereInput = {};
    if (f.status) where.status = f.status;
    if (f.payment === 'PREPAID') where.paymentMethod = { in: PREPAID };
    else if (f.payment === 'COD') where.paymentMethod = 'CASH';
    else if (f.payment) where.paymentMethod = f.payment as PaymentMethod;
    if (f.cityId) where.destinationCityId = f.cityId;
    if (f.suburb) where.deliveryAddress = { path: ['suburb'], string_contains: f.suburb };
    const shipmentFilters: Prisma.ShipmentWhereInput[] = [];
    if (f.branchId) shipmentFilters.push({ storeBranchId: f.branchId });
    if (f.risk) {
      const soon = new Date(now.getTime() + 5 * 60 * 1000);
      const waiting = { acceptedAt: null, status: 'PROCESSING' as const };
      if (f.risk === 'BREACHED') shipmentFilters.push({ ...waiting, acceptBy: { lt: now } });
      else if (f.risk === 'AT_RISK') shipmentFilters.push({ ...waiting, acceptBy: { gte: now, lt: soon } });
      else shipmentFilters.push({ ...waiting, acceptBy: { lt: soon } });
      where.status = 'CONFIRMED';
    }
    if (shipmentFilters.length) where.shipments = { some: { AND: shipmentFilters } };
    if (f.q) {
      const like = { contains: f.q, mode: 'insensitive' as const };
      where.OR = [{ reference: like }, { recipientName: like }, { recipientPhone: like }, { user: { email: like } }, { shipments: { some: { reference: like } } }];
    }
    const [total, rows] = await Promise.all([
      prisma.marketOrder.count({ where }),
      prisma.marketOrder.findMany({
        where, orderBy: { createdAt: 'desc' }, skip: (f.page - 1) * PAGE, take: PAGE,
        select: {
          id: true, reference: true, createdAt: true, status: true, paymentStatus: true, paymentMethod: true, paymentCurrency: true,
          totalUsd: true, totalZwg: true, recipientName: true, deliveryMode: true, deliveryAddress: true,
          destinationCity: { select: { name: true } },
          shipments: { select: { status: true, acceptBy: true, acceptedAt: true, storeBranch: { select: { name: true, seller: { select: { businessName: true } } } }, deliveryJob: { select: { status: true } } } },
        },
      }),
    ]);
    const items = rows.map((o) => {
      const risks = o.shipments.map((s) => (s.status === 'PROCESSING' ? acceptRisk(s.acceptBy, s.acceptedAt, now) : null));
      const addr = (o.deliveryAddress ?? {}) as { suburb?: string | null };
      return {
        id: o.id, reference: o.reference, createdAt: o.createdAt, status: o.status, paymentStatus: o.paymentStatus,
        paymentMethod: o.paymentMethod, paymentCurrency: o.paymentCurrency, totalUsd: n(o.totalUsd), totalZwg: n(o.totalZwg),
        buyer: o.recipientName, city: o.destinationCity.name, suburb: addr.suburb ?? null, mode: o.deliveryMode,
        stores: [...new Set(o.shipments.map((s) => s.storeBranch ? `${s.storeBranch.seller.businessName} · ${s.storeBranch.name}` : 'Kuwana hub'))],
        parcels: o.shipments.length,
        stage: o.shipments.map((s) => s.deliveryJob?.status ?? s.status)[0] ?? null,
        risk: risks.includes('BREACHED') ? 'BREACHED' : risks.includes('AT_RISK') ? 'AT_RISK' : null,
      };
    });
    return { total, page: f.page, pageSize: PAGE, items };
  },

  /** Everything about one order for the slide-over */
  async order(id: string, now = new Date()) {
    const o = await prisma.marketOrder.findUnique({
      where: { id },
      include: {
        user: { select: { id: true, email: true, phone: true, phoneVerified: true, codTrustScore: true, profile: { select: { fullName: true } } } },
        destinationCity: { select: { name: true } },
        pickupPoint: { select: { name: true, code: true } },
        items: { include: { seller: { select: { businessName: true } }, offer: { select: { storeBranch: { select: { name: true } } } }, product: { select: { slug: true, buyBoxOfferId: true, offers: { where: { isActive: true }, orderBy: { priceUsd: 'asc' }, select: { id: true, priceUsd: true, stockQty: true, isBuyBoxWinner: true, seller: { select: { businessName: true } }, storeBranch: { select: { name: true } } } } } } } },
        shipments: {
          orderBy: { sequence: 'asc' },
          include: {
            storeBranch: { select: { id: true, name: true, phone: true, seller: { select: { businessName: true } } } },
            hub: { select: { name: true } },
            storeEvents: { orderBy: { createdAt: 'asc' } },
            deliveryJob: { include: { driver: { select: { id: true, vehicleReg: true, user: { select: { email: true, phone: true, profile: { select: { fullName: true } } } } } } } },
          },
        },
        returns: { select: { id: true, reference: true, status: true, reason: true, refundUsd: true, refundDestination: true, refundManual: true, manualRefundPaidAt: true, createdAt: true, resolvedAt: true } },
        ledgerEntries: { orderBy: { createdAt: 'asc' }, select: { id: true, type: true, grossUsd: true, walletDeltaUsd: true, platformRevenueUsd: true, memo: true, createdAt: true } },
      },
    });
    if (!o) throw new NotFoundError('Order');
    const shipmentIds = o.shipments.map((s) => s.id);
    const [payments, audits] = await Promise.all([
      prisma.payment.findMany({ where: { checkoutRef: o.id }, orderBy: { createdAt: 'asc' }, select: { id: true, gateway: true, method: true, status: true, amount: true, currency: true, gatewayRef: true, failureCode: true, createdAt: true } }),
      prisma.auditLog.findMany({ where: { targetId: { in: [o.id, ...shipmentIds, ...o.returns.map((r) => r.id)] } }, orderBy: { createdAt: 'asc' }, include: { actor: { select: { email: true, profile: { select: { fullName: true } } } } } }),
    ]);

    // Timeline: one list from every source
    const tl: Array<{ at: Date; text: string; who?: string; tone?: 'good' | 'bad' | 'info' }> = [];
    tl.push({ at: o.createdAt, text: `Order placed · ${o.paymentMethod.toLowerCase()} · $${o.totalUsd.toFixed(2)}` });
    for (const p of payments) tl.push({ at: p.createdAt, text: `Payment ${p.status.toLowerCase()} · ${p.gateway} ${p.method}${p.failureCode ? ` (${p.failureCode})` : ''}`, tone: p.status === 'SUCCEEDED' ? 'good' : p.status === 'FAILED' ? 'bad' : 'info' });
    if (o.confirmedAt) tl.push({ at: o.confirmedAt, text: 'Order confirmed', tone: 'good' });
    for (const s of o.shipments) {
      const tag = `Parcel ${s.reference}`;
      for (const e of s.storeEvents) tl.push({ at: e.createdAt, text: `${tag}: store ${e.type.toLowerCase().replace(/_/g, ' ')}${e.onTime === false ? ' (late)' : ''}${e.note ? ` · ${e.note}` : ''}`, tone: e.type === 'TIMED_OUT' || e.type === 'OUT_OF_STOCK' ? 'bad' : 'info' });
      if (s.packedAt) tl.push({ at: s.packedAt, text: `${tag}: packed` });
      const j = s.deliveryJob;
      if (j?.broadcastAt) tl.push({ at: j.broadcastAt, text: `${tag}: offered to drivers` });
      if (j?.claimedAt) tl.push({ at: j.claimedAt, text: `${tag}: claimed by ${nameOf(j.driver?.user)}` });
      if (j?.pickedUpAt) tl.push({ at: j.pickedUpAt, text: `${tag}: collected from the store (PIN checked)` });
      if (j?.failedAt) tl.push({ at: j.failedAt, text: `${tag}: delivery failed${j.failReason ? ` · ${j.failReason.toLowerCase().replace(/_/g, ' ')}` : ''}${j.failNote ? ` · ${j.failNote}` : ''}`, tone: 'bad' });
      if (j?.returnedAt) tl.push({ at: j.returnedAt, text: `${tag}: back at the store` });
      if (s.deliveredAt) tl.push({ at: s.deliveredAt, text: `${tag}: delivered`, tone: 'good' });
      if (j?.cancelledAt) tl.push({ at: j.cancelledAt, text: `${tag}: job cancelled${j.cancelReason ? ` · ${j.cancelReason}` : ''}`, tone: 'bad' });
    }
    for (const r of o.returns) {
      tl.push({ at: r.createdAt, text: `Return ${r.reference} opened · ${r.reason.toLowerCase().replace(/_/g, ' ')}` });
      if (r.resolvedAt) tl.push({ at: r.resolvedAt, text: `Return ${r.reference} ${r.status.toLowerCase()}${r.refundUsd ? ` · $${n(r.refundUsd).toFixed(2)}` : ''}` });
    }
    for (const a of audits) {
      const m = (a.metadata ?? {}) as { reason?: string };
      tl.push({ at: a.createdAt, text: `Admin: ${a.action.toLowerCase().replace(/_/g, ' ')}${m.reason ? ` · “${m.reason}”` : ''}`, who: nameOf(a.actor), tone: 'info' });
    }
    if (o.cancelledAt) tl.push({ at: o.cancelledAt, text: `Order cancelled${o.cancelReason ? ` · ${o.cancelReason}` : ''}`, tone: 'bad' });
    tl.sort((a, b) => a.at.getTime() - b.at.getTime());

    return {
      id: o.id, reference: o.reference, status: o.status, paymentStatus: o.paymentStatus, paymentMethod: o.paymentMethod,
      paymentCurrency: o.paymentCurrency, rate: n(o.lockedExchangeRate), createdAt: o.createdAt, confirmedAt: o.confirmedAt,
      cancelledAt: o.cancelledAt, cancelReason: o.cancelReason, payoutHoldAt: o.payoutHoldAt, payoutHoldReason: o.payoutHoldReason,
      totals: {
        itemsUsd: n(o.itemsSubtotalUsd), deliveryUsd: n(o.deliveryFeeUsd), codFeeUsd: n(o.codFeeUsd), discountUsd: n(o.discountUsd),
        totalUsd: n(o.totalUsd), totalZwg: n(o.totalZwg), depositUsd: n(o.depositUsd), cashDueUsd: n(o.cashDueUsd),
      },
      buyer: { id: o.user.id, name: nameOf(o.user), email: o.user.email, phone: o.user.phone, phoneVerified: o.user.phoneVerified, codTrustScore: o.user.codTrustScore },
      recipient: { name: o.recipientName, phone: o.recipientPhone },
      delivery: { mode: o.deliveryMode, speed: o.deliverySpeed, city: o.destinationCity.name, address: o.deliveryAddress, pickupPoint: o.pickupPoint },
      collectionPin: o.deliveryMode === 'PICKUP' ? { set: !!o.collectionPinHash, attempts: o.pinAttempts } : null,
      items: o.items.map((i) => {
        const offers = i.product.offers;
        const cheapest = offers[0];
        return {
          id: i.id, title: i.title, sku: i.sku, imageUrl: i.imageUrl, quantity: i.quantity, unitPriceUsd: n(i.unitPriceUsd), lineTotalUsd: n(i.lineTotalUsd),
          commissionUsd: n(i.commissionUsd), sellerNetUsd: n(i.sellerNetUsd), seller: i.seller.businessName, branch: i.offer.storeBranch?.name ?? null,
          productSlug: i.product.slug,
          buyBox: {
            offerCount: offers.length,
            boughtFromWinner: i.product.buyBoxOfferId === i.offerId,
            winner: offers.find((x) => x.isBuyBoxWinner) ? { seller: offers.find((x) => x.isBuyBoxWinner)!.seller.businessName, priceUsd: n(offers.find((x) => x.isBuyBoxWinner)!.priceUsd) } : null,
            cheapestNowUsd: cheapest ? n(cheapest.priceUsd) : null,
            rank: offers.findIndex((x) => x.id === i.offerId) + 1 || null,
          },
        };
      }),
      shipments: o.shipments.map((s) => {
        const j = s.deliveryJob;
        return {
          id: s.id, reference: s.reference, status: s.status, tier: s.tier,
          store: s.storeBranch ? { id: s.storeBranch.id, name: `${s.storeBranch.seller.businessName} · ${s.storeBranch.name}`, phone: s.storeBranch.phone } : null,
          hub: s.hub?.name ?? null,
          acceptBy: s.acceptBy, acceptedAt: s.acceptedAt, risk: s.status === 'PROCESSING' ? acceptRisk(s.acceptBy, s.acceptedAt, now) : null,
          reassignCount: s.reassignCount,
          canCancel: !!s.storeBranchId && ['PROCESSING', 'PACKED'].includes(s.status) && (!j || ['AWAITING_STORE', 'OPEN', 'CLAIMED'].includes(j.status)),
          canReassign: !!s.storeBranchId && s.status === 'PROCESSING',
          job: j ? {
            id: j.id, reference: j.reference, status: j.status, distanceKm: n(j.distanceKm), driverFeeUsd: n(j.driverFeeUsd), codAmountUsd: n(j.codAmountUsd),
            driver: j.driver ? { id: j.driver.id, name: nameOf(j.driver.user), phone: j.driver.user.phone, vehicleReg: j.driver.vehicleReg } : null,
            pickupPin: { set: !!j.pickupPinHash, attempts: j.pinAttempts, used: !!j.pickedUpAt },
            deliveryCode: { set: !!j.deliveryOtpHash, attempts: j.otpAttempts, used: !!j.deliveredAt },
            failReason: j.failReason, failNote: j.failNote,
          } : null,
        };
      }),
      returns: o.returns.map((r) => ({ ...r, refundUsd: r.refundUsd ? n(r.refundUsd) : null })),
      payments: payments.map((p) => ({ ...p, amount: n(p.amount) })),
      ledger: o.ledgerEntries.map((l) => ({ id: l.id, type: l.type, grossUsd: n(l.grossUsd), walletDeltaUsd: n(l.walletDeltaUsd), platformRevenueUsd: n(l.platformRevenueUsd), memo: l.memo, createdAt: l.createdAt })),
      timeline: tl,
    };
  },

  /** Cancel every parcel that can still be cancelled (each one refunds itself) */
  async cancelOrder(id: string, adminId: string, reason: string) {
    const o = await prisma.marketOrder.findUnique({ where: { id }, include: { shipments: { include: { deliveryJob: true } } } });
    if (!o) throw new NotFoundError('Order');
    if (o.status === 'CANCELLED') throw new BadRequestError('This order is already cancelled');
    if (o.status === 'PENDING_PAYMENT' || o.status === 'AWAITING_COD_OTP' || o.status === 'AWAITING_DEPOSIT') {
      // Nothing paid yet: release the stock and close it
      await prisma.$transaction(async (tx) => {
        const items = await tx.marketOrderItem.findMany({ where: { orderId: id } });
        for (const i of items) await tx.offer.update({ where: { id: i.offerId }, data: { stockQty: { increment: i.quantity } } });
        await tx.shipment.updateMany({ where: { orderId: id }, data: { status: 'CANCELLED' } });
        await tx.marketOrder.update({ where: { id }, data: { status: 'CANCELLED', cancelledAt: new Date(), cancelReason: `Cancelled by Kuwana: ${reason}` } });
      });
      return { cancelled: o.shipments.length, refundUsd: 0, skipped: [] as string[] };
    }
    let refund = 0;
    let cancelled = 0;
    const skipped: string[] = [];
    for (const s of o.shipments) {
      if (['CANCELLED', 'DELIVERED', 'COLLECTED', 'RETURNED'].includes(s.status)) continue;
      try {
        const r = await storeOrdersService.adminCancel(s.id, adminId, reason);
        refund += r.refundUsd;
        cancelled++;
      } catch (e) {
        skipped.push(`${s.reference}: ${(e as Error).message}`);
      }
    }
    if (!cancelled && skipped.length) throw new BadRequestError(skipped.join('; '));
    return { cancelled, refundUsd: Math.round(refund * 100) / 100, skipped };
  },

  /** Parcels waiting for a store to accept, nearest deadline first */
  async acceptQueue(now = new Date()) {
    const rows = await prisma.shipment.findMany({
      where: { status: 'PROCESSING', acceptedAt: null, storeBranchId: { not: null }, order: { status: 'CONFIRMED' } },
      orderBy: { acceptBy: 'asc' }, take: 200,
      select: { id: true, reference: true, acceptBy: true, reassignCount: true, createdAt: true, orderId: true, order: { select: { reference: true, totalUsd: true } }, storeBranch: { select: { id: true, name: true, phone: true, seller: { select: { businessName: true } } } } },
    });
    const settings = await prisma.marketSettings.findUnique({ where: { id: 1 }, select: { storeAcceptSlaMinutes: true } });
    return {
      slaMinutes: settings?.storeAcceptSlaMinutes ?? 15,
      items: rows.map((s) => ({
        id: s.id, reference: s.reference, orderId: s.orderId, orderRef: s.order.reference, totalUsd: n(s.order.totalUsd),
        store: s.storeBranch ? `${s.storeBranch.seller.businessName} · ${s.storeBranch.name}` : '', branchId: s.storeBranch?.id ?? null, phone: s.storeBranch?.phone ?? null,
        acceptBy: s.acceptBy, minutesLeft: s.acceptBy ? Math.round((s.acceptBy.getTime() - now.getTime()) / 60000) : null,
        risk: acceptRisk(s.acceptBy, null, now), reassignCount: s.reassignCount,
      })),
    };
  },

  /** Push the store (owner + branch staff) about a waiting parcel */
  async nudgeStore(shipmentId: string) {
    const s = await prisma.shipment.findUnique({ where: { id: shipmentId }, select: { reference: true, orderId: true, acceptedAt: true, storeBranch: { select: { name: true, seller: { select: { userId: true } }, staff: { where: { status: 'ACTIVE' }, select: { id: true } } } } } });
    if (!s?.storeBranch) throw new NotFoundError('Parcel');
    if (s.acceptedAt) throw new BadRequestError('The store has already accepted this parcel');
    await sendPushToUsers([s.storeBranch.seller.userId, ...s.storeBranch.staff.map((u) => u.id)], {
      title: 'Order waiting for you',
      body: `Parcel ${s.reference} at ${s.storeBranch.name} still needs accepting. Open the store portal now.`,
      data: { type: 'STORE_ORDER', orderId: s.orderId },
    });
    return { nudged: true };
  },

  /** Failed deliveries, from failure through return to the store */
  async failedDeliveries(days: number, now = new Date()) {
    const since = new Date(now.getTime() - days * DAY);
    const jobs = await prisma.deliveryJob.findMany({
      where: { failedAt: { gte: since } }, orderBy: { failedAt: 'desc' }, take: 200,
      select: {
        id: true, reference: true, status: true, failedAt: true, returnedAt: true, failReason: true, failNote: true, codAmountUsd: true, parcelValueUsd: true,
        shipment: { select: { id: true, reference: true, orderId: true, status: true, order: { select: { reference: true } } } },
        pickupBranch: { select: { name: true, seller: { select: { businessName: true } } } },
        driver: { select: { id: true, user: { select: { email: true, profile: { select: { fullName: true } } } } } },
      },
    });
    return jobs.map((j) => ({
      id: j.id, reference: j.reference, status: j.status, failedAt: j.failedAt, returnedAt: j.returnedAt,
      reason: j.failReason, note: j.failNote, parcelValueUsd: n(j.parcelValueUsd), codAmountUsd: n(j.codAmountUsd),
      shipmentId: j.shipment.id, parcel: j.shipment.reference, parcelStatus: j.shipment.status, orderId: j.shipment.orderId, orderRef: j.shipment.order.reference,
      store: `${j.pickupBranch.seller.businessName} · ${j.pickupBranch.name}`, driver: nameOf(j.driver?.user), driverId: j.driver?.id ?? null,
      hoursOut: j.returnedAt ? null : j.failedAt ? Math.round((now.getTime() - j.failedAt.getTime()) / 36e5 * 10) / 10 : null,
    }));
  },

  /** Searchable audit trail */
  async audit(f: z.infer<typeof auditQuerySchema>) {
    const where: Prisma.AuditLogWhereInput = {};
    if (f.action) where.action = f.action as never;
    if (f.actorId) where.actorId = f.actorId;
    if (f.targetType) where.targetType = f.targetType;
    if (f.from || f.to) where.createdAt = { ...(f.from ? { gte: f.from } : {}), ...(f.to ? { lte: f.to } : {}) };
    if (f.q) {
      const like = { contains: f.q, mode: 'insensitive' as const };
      where.OR = [
        { targetId: f.q }, { actor: { email: like } }, { actor: { profile: { fullName: like } } },
        { metadata: { path: ['reason'], string_contains: f.q } }, { metadata: { path: ['path'], string_contains: f.q } },
      ];
    }
    const [total, rows, actors] = await Promise.all([
      prisma.auditLog.count({ where }),
      prisma.auditLog.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (f.page - 1) * 40, take: 40, include: { actor: { select: { id: true, email: true, role: true, profile: { select: { fullName: true } } } } } }),
      prisma.user.findMany({ where: { role: 'ADMIN' }, select: { id: true, email: true, profile: { select: { fullName: true } } } }),
    ]);
    return {
      total, page: f.page, pageSize: 40,
      admins: actors.map((a) => ({ id: a.id, name: nameOf(a) })),
      items: rows.map((r) => {
        const m = (r.metadata ?? {}) as { method?: string; path?: string; reason?: string; changes?: Record<string, unknown> };
        return {
          id: r.id, at: r.createdAt, action: r.action, actor: r.actor ? { id: r.actor.id, name: nameOf(r.actor), role: r.actor.role } : null,
          targetType: r.targetType, targetId: r.targetId, method: m.method ?? null, path: m.path ?? null, reason: m.reason ?? null, changes: m.changes ?? null,
          ip: r.ipAddress,
        };
      }),
    };
  },

  // ── Admin team ──
  async team() {
    const admins = await prisma.user.findMany({ where: { role: 'ADMIN' }, orderBy: { createdAt: 'asc' }, select: { id: true, email: true, status: true, adminScopes: true, createdAt: true, profile: { select: { fullName: true } } } });
    return admins.map((a) => ({ id: a.id, name: nameOf(a), email: a.email, status: a.status, scopes: a.adminScopes, can: permissions(a.adminScopes), createdAt: a.createdAt }));
  },

  async addTeamMember(dto: z.infer<typeof teamCreateSchema>) {
    if (await prisma.user.findUnique({ where: { email: dto.email } })) throw new ConflictError('Someone already uses that email');
    const u = await prisma.user.create({
      data: { email: dto.email, passwordHash: await bcrypt.hash(dto.password, 12), role: 'ADMIN', adminScopes: dto.scopes, emailVerified: true, profile: { create: { fullName: dto.fullName } } },
    });
    return { id: u.id };
  },

  async updateTeamMember(actorId: string, userId: string, dto: z.infer<typeof teamUpdateSchema>) {
    const u = await prisma.user.findUnique({ where: { id: userId }, select: { role: true, adminScopes: true } });
    if (!u || u.role !== 'ADMIN') throw new NotFoundError('Admin');
    if (userId === actorId) throw new BadRequestError('Ask another super admin to change your own access');
    // Never leave Kuwana without a super admin
    const losingSuper = u.adminScopes.length === 0 && (dto.scopes.length > 0 || dto.active === false);
    if (losingSuper) {
      const supers = await prisma.user.count({ where: { role: 'ADMIN', status: 'ACTIVE', adminScopes: { isEmpty: true } } });
      if (supers <= 1) throw new BadRequestError('This is the last super admin');
    }
    await prisma.user.update({
      where: { id: userId },
      data: { adminScopes: dto.scopes, ...(dto.active === undefined ? {} : { status: dto.active ? 'ACTIVE' : 'SUSPENDED' }) },
    });
    if (dto.active === false) await prisma.refreshToken.deleteMany({ where: { userId } });
    forgetAccountStatus(userId);
    return { id: userId, scopes: dto.scopes };
  },
};
