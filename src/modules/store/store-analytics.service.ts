import { Prisma } from '@prisma/client';
import prisma from '../../lib/prisma';
import { StoreContext } from './store.context';

export interface DailyMetric {
  date: string; // YYYY-MM-DD
  value: number;
}

export interface StoreAnalytics {
  slaScore: {
    current: number;
    trend: DailyMetric[]; // last 90 days
  };
  acceptanceRate: {
    current: number; // % of orders accepted
    trend: DailyMetric[];
  };
  avgPackingTime: {
    current: number; // minutes
    trend: DailyMetric[]; // average minutes per day
  };
  customerRating: {
    current: number; // average rating
    count: number; // number of reviews
    trend: DailyMetric[]; // average rating per day
  };
  revenue: {
    last30Days: number;
    trend: DailyMetric[]; // daily revenue, last 90 days
  };
  performance: {
    acceptedCount: number; // last 30 days
    readyOnTimeCount: number;
    readyLateCount: number;
    timedOutCount: number;
    outOfStockCount: number;
  };
}

export const storeAnalyticsService = {
  async getAnalytics(ctx: StoreContext): Promise<StoreAnalytics> {
    const now = new Date();
    const thirtyDaysAgo = new Date(now.getTime() - 30 * 86_400_000);
    const ninetyDaysAgo = new Date(now.getTime() - 90 * 86_400_000);

    // Current SLA score and trend
    const slaScoreCurrent = await prisma.sellerProfile.findUniqueOrThrow({
      where: { id: ctx.sellerId },
      select: { slaScore: true, ratingAvg: true, ratingCount: true },
    });

    // SLA trend: group by date from last 90 days
    const slaEvents = await prisma.storeOrderEvent.findMany({
      where: {
        sellerId: ctx.sellerId,
        branchId: { in: ctx.branchIds },
        createdAt: { gte: ninetyDaysAgo },
        type: { in: ['READY', 'TIMED_OUT', 'OUT_OF_STOCK'] },
      },
      select: { createdAt: true, type: true, onTime: true },
    });

    const slaTrend = computeTrend(slaEvents.map((e) => ({
      date: e.createdAt,
      value: e.type === 'READY' && e.onTime ? 1 : 0,
      total: 1,
    })));

    // Acceptance rate: orders accepted vs total (last 30 days)
    const acceptanceEvents = await prisma.storeOrderEvent.findMany({
      where: {
        sellerId: ctx.sellerId,
        branchId: { in: ctx.branchIds },
        createdAt: { gte: thirtyDaysAgo },
        type: { in: ['ACCEPTED', 'TIMED_OUT'] },
      },
      select: { createdAt: true, type: true },
    });

    const totalOrdersOffered = acceptanceEvents.length;
    const acceptedCount = acceptanceEvents.filter((e) => e.type === 'ACCEPTED').length;
    const acceptanceRateCurrent = totalOrdersOffered > 0 ? (acceptedCount / totalOrdersOffered) * 100 : 0;

    const acceptanceTrend = computeTrend(
      acceptanceEvents.map((e) => ({
        date: e.createdAt,
        value: e.type === 'ACCEPTED' ? 1 : 0,
        total: 1,
      })),
    );

    // Packing time: average time from accept to ready (last 30 days)
    const packingTimes = await prisma.storeOrderEvent.findMany({
      where: {
        sellerId: ctx.sellerId,
        branchId: { in: ctx.branchIds },
        createdAt: { gte: thirtyDaysAgo },
        type: 'READY',
      },
      select: { shipmentId: true, createdAt: true },
    });

    const shipmentIds = packingTimes.map((e) => e.shipmentId);
    const acceptedEvents = await prisma.storeOrderEvent.findMany({
      where: { shipmentId: { in: shipmentIds }, type: 'ACCEPTED' },
      select: { shipmentId: true, createdAt: true },
    });

    // Accepted time from the event, else the parcel itself; parcels with neither are skipped
    // (measuring from 0 would count minutes since 1970)
    const acceptByShipment = new Map(acceptedEvents.map((e) => [e.shipmentId, e.createdAt]));
    const missing = shipmentIds.filter((id) => !acceptByShipment.has(id));
    if (missing.length) {
      for (const s of await prisma.shipment.findMany({ where: { id: { in: missing }, acceptedAt: { not: null } }, select: { id: true, acceptedAt: true } })) {
        acceptByShipment.set(s.id, s.acceptedAt!);
      }
    }
    const packingTimesWithDiff = packingTimes
      .filter((e) => acceptByShipment.has(e.shipmentId))
      .map((e) => ({
        date: e.createdAt,
        mins: (e.createdAt.getTime() - acceptByShipment.get(e.shipmentId)!.getTime()) / 60_000,
      }))
      // Ignore impossible values (clock skew, or a parcel re-accepted after a reassignment)
      .filter((e) => e.mins >= 0 && e.mins < 24 * 60);

    const avgPackingTime = packingTimesWithDiff.length > 0
      ? packingTimesWithDiff.reduce((sum, e) => sum + e.mins, 0) / packingTimesWithDiff.length
      : 0;

    const packingTrend = computeTrend(
      packingTimesWithDiff.map((e) => ({
        date: e.date,
        value: e.mins,
        total: 1,
      })),
    );

    // Revenue trend (last 90 days) - from ledger
    const ledgerEntries = await prisma.ledgerEntry.findMany({
      where: {
        sellerId: ctx.sellerId,
        createdAt: { gte: ninetyDaysAgo },
        type: 'SALE',
      },
      select: { createdAt: true, sellerNetUsd: true },
    });

    const revenueTrend = computeTrend(
      ledgerEntries.map((e) => ({
        date: e.createdAt,
        value: e.sellerNetUsd.toNumber(),
        total: 1,
      })),
    );

    const last30DaysRevenue = ledgerEntries
      .filter((e) => e.createdAt >= thirtyDaysAgo)
      .reduce((sum, e) => sum + e.sellerNetUsd.toNumber(), 0);

    // Performance metrics (last 30 days)
    const performance = await prisma.storeOrderEvent.findMany({
      where: {
        sellerId: ctx.sellerId,
        branchId: { in: ctx.branchIds },
        createdAt: { gte: thirtyDaysAgo },
      },
      select: { type: true },
    });

    const perfByType = performance.reduce(
      (acc, e) => ({ ...acc, [e.type]: (acc[e.type] ?? 0) + 1 }),
      {} as Record<string, number>,
    );

    // Rating trend (last 90 days) - via shipment FK
    const branchShipmentIds = await prisma.shipment.findMany({
      where: { storeBranchId: { in: ctx.branchIds } },
      select: { id: true },
    });
    const ratings = await prisma.marketReview.findMany({
      where: {
        createdAt: { gte: ninetyDaysAgo },
        shipmentId: { in: branchShipmentIds.map((s) => s.id) },
      },
      select: { createdAt: true, storeRating: true },
    });

    const ratingTrend = computeTrend(
      ratings
        .filter((r) => r.storeRating !== null)
        .map((r) => ({
          date: r.createdAt,
          value: r.storeRating!,
          total: 1,
        })),
    );

    return {
      slaScore: {
        current: slaScoreCurrent.slaScore.toNumber(),
        trend: slaTrend,
      },
      acceptanceRate: {
        current: Math.round(acceptanceRateCurrent * 10) / 10,
        trend: acceptanceTrend,
      },
      avgPackingTime: {
        current: Math.round(avgPackingTime * 10) / 10,
        trend: packingTrend,
      },
      customerRating: {
        current: slaScoreCurrent.ratingAvg,
        count: slaScoreCurrent.ratingCount,
        trend: ratingTrend,
      },
      revenue: {
        last30Days: Math.round(last30DaysRevenue * 100) / 100,
        trend: revenueTrend,
      },
      performance: {
        acceptedCount: perfByType.ACCEPTED ?? 0,
        readyOnTimeCount: (perfByType.READY ?? 0),
        readyLateCount: 0, // Will be calculated from READY events with onTime: false if needed
        timedOutCount: perfByType.TIMED_OUT ?? 0,
        outOfStockCount: perfByType.OUT_OF_STOCK ?? 0,
      },
    };
  },
};

/** Group events by date and compute daily average/sum */
function computeTrend(events: Array<{ date: Date; value: number; total: number }>): DailyMetric[] {
  if (events.length === 0) return [];

  const byDate = new Map<string, { sum: number; count: number }>();
  for (const e of events) {
    const key = e.date.toISOString().split('T')[0];
    const existing = byDate.get(key) || { sum: 0, count: 0 };
    byDate.set(key, { sum: existing.sum + e.value, count: existing.count + e.total });
  }

  return Array.from(byDate.entries())
    .sort(([dateA], [dateB]) => dateA.localeCompare(dateB))
    .map(([date, { sum, count }]) => ({
      date,
      value: Math.round((sum / count) * 100) / 100,
    }));
}
