import { z } from 'zod';
import prisma from '../../lib/prisma';
import { DISPATCH_THRESHOLDS } from '../control/dispatch.service';
import { currencyService } from '../currency/currency.service';
import { getMarketSettings } from '../market/market.settings';
import { driversService } from './drivers.service';

/**
 * Driver workspace: the status bar (online, wallet vs collateral, SLA and rating), the SLA scorecard,
 * trip history with a per-trip money breakdown, and batched location pings (queued while offline).
 */

const n = (v: unknown) => (v === null || v === undefined ? 0 : Number(v));
const DAY = 86_400_000;

export const locationBatchSchema = z.object({
  points: z.array(z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
    accuracy: z.number().min(0).max(100_000).optional(),
    at: z.coerce.date(),
  })).min(1).max(200),
});
export const tripsQuerySchema = z.object({
  filter: z.enum(['all', 'delivered', 'returned']).default('all'),
  page: z.coerce.number().int().min(1).max(500).default(1),
});

/** On time = collected within 45 min of claiming; delivered within 3 min/km + 30 min of collecting (same rules as Kuwana's dispatch board) */
function onTime(j: { claimedAt: Date | null; pickedUpAt: Date | null; deliveredAt: Date | null; distanceKm: unknown }) {
  const pickup = j.claimedAt && j.pickedUpAt ? (j.pickedUpAt.getTime() - j.claimedAt.getTime()) / 60000 <= DISPATCH_THRESHOLDS.pickupMinutes : null;
  const delivery = j.pickedUpAt && j.deliveredAt ? (j.deliveredAt.getTime() - j.pickedUpAt.getTime()) / 60000 <= n(j.distanceKm) * 3 + DISPATCH_THRESHOLDS.deliverySlackMinutes : null;
  return { pickup, delivery };
}
const pct = (num: number, den: number) => (den ? Math.round((num / den) * 100) : null);

export const driverWorkspaceService = {
  /** Status bar + scorecard in one call (polled every 30 s by the app) */
  async summary(userId: string, now = new Date()) {
    const d = await driversService.requireApproved(userId);
    const since = new Date(now.getTime() - 30 * DAY);
    const [wallet, settings, rate, recent, active, handBacks, takenOff] = await Promise.all([
      prisma.driverWallet.findUnique({ where: { driverId: d.id } }),
      getMarketSettings(),
      currencyService.getUsdToZwg(),
      prisma.deliveryJob.findMany({ where: { driverId: d.id, claimedAt: { gte: since } }, select: { status: true, claimedAt: true, pickedUpAt: true, deliveredAt: true, failedAt: true, distanceKm: true } }),
      prisma.deliveryJob.findMany({ where: { driverId: d.id, status: { in: ['CLAIMED', 'IN_TRANSIT', 'RETURNING'] } }, orderBy: { claimedAt: 'asc' }, select: { id: true, reference: true, status: true, arrivedAtStoreAt: true, arrivedAtDropoffAt: true, codAmountUsd: true } }),
      prisma.driverWalletEntry.count({ where: { driverId: d.id, createdAt: { gte: since }, type: 'COLLATERAL_RELEASE', memo: { startsWith: 'Handed back' } } }),
      prisma.driverWalletEntry.count({ where: { driverId: d.id, createdAt: { gte: since }, type: 'COLLATERAL_RELEASE', memo: { startsWith: 'Taken off you' } } }),
    ]);
    const checks = recent.map(onTime);
    const pickups = checks.filter((c) => c.pickup !== null);
    const drops = checks.filter((c) => c.delivery !== null);
    const delivered = recent.filter((j) => j.deliveredAt).length;
    const failed = recent.filter((j) => j.failedAt).length;
    const claimed = recent.length + handBacks + takenOff;
    const sla = {
      onTimePickupPct: pct(pickups.filter((c) => c.pickup).length, pickups.length),
      onTimeDeliveryPct: pct(drops.filter((c) => c.delivery).length, drops.length),
      /** Jobs taken that ended delivered, out of all taken (hand-backs and no-shows count against) */
      completionPct: pct(delivered, claimed),
      jobs30d: claimed, delivered30d: delivered, failed30d: failed, handBacks30d: handBacks, takenOff30d: takenOff,
    };
    const parts = [sla.onTimePickupPct, sla.onTimeDeliveryPct, sla.completionPct].filter((x): x is number => x !== null);
    const score = parts.length ? Math.round(parts.reduce((a, b) => a + b, 0) / parts.length) : null;
    const warnings: string[] = [];
    if (takenOff > 0) warnings.push(`Kuwana took ${takenOff} job${takenOff === 1 ? '' : 's'} off you for not collecting in time. Repeated no-shows lower the jobs you see.`);
    if (handBacks >= 3) warnings.push(`You handed back ${handBacks} jobs this month. Only claim what you can collect straight away.`);
    if (sla.onTimePickupPct !== null && sla.onTimePickupPct < 80) warnings.push('Collect parcels within 45 minutes of claiming them; stores and buyers are waiting.');
    if (sla.onTimeDeliveryPct !== null && sla.onTimeDeliveryPct < 80) warnings.push('Deliveries are running late. Go straight from the store to the buyer.');
    if (d.ratingCount >= 5 && d.ratingAvg < 4) warnings.push('Your rating is below 4 stars. Be polite, call ahead and check the PIN at the door.');
    if (d.licenseExpiry && d.licenseExpiry.getTime() < now.getTime() + 30 * DAY) warnings.push(d.licenseExpiry < now ? 'Your licence has expired. Upload a new one to keep driving.' : 'Your licence expires within 30 days. Renew it in time.');

    const locationAgeS = d.locationUpdatedAt ? Math.round((now.getTime() - d.locationUpdatedAt.getTime()) / 1000) : null;
    return {
      isOnline: d.isOnline,
      location: { ageSeconds: locationAgeS, accuracyM: d.locationAccuracyM, lat: d.lat, lng: d.lng },
      wallet: {
        floatUsd: n(wallet?.availableFloatUsd), collateralUsd: n(wallet?.lockedFloatUsd), earningsUsd: n(wallet?.withdrawableEarningsUsd),
        zwgPerUsd: rate ? rate.rate.toNumber() : null,
      },
      capacity: { activeJobs: active.length, maxActiveJobs: settings.driverMaxActiveJobs, maxParcelValueUsd: d.maxParcelValueUsd ? n(d.maxParcelValueUsd) : null },
      active: active.map((j) => ({ id: j.id, reference: j.reference, status: j.status, cash: n(j.codAmountUsd) > 0 })),
      rating: d.ratingAvg, ratingCount: d.ratingCount, completedJobs: d.completedJobs,
      sla: { ...sla, score },
      warnings,
      compliance: {
        kycStatus: d.kycStatus, vehicleClass: d.vehicleClass, vehicleReg: d.vehicleReg, vehicleDescription: d.vehicleDescription,
        licenseNumber: d.licenseNumber, licenseExpiry: d.licenseExpiry,
        documents: { id: !!d.idDocUrl, license: !!d.licenseDocUrl, selfie: !!d.selfieUrl },
      },
    };
  },

  /** Store the latest of a batch of GPS points (the phone queues them while offline) */
  async location(userId: string, dto: z.infer<typeof locationBatchSchema>) {
    const d = await driversService.requireApproved(userId);
    const latest = [...dto.points].sort((a, b) => b.at.getTime() - a.at.getTime())[0];
    const at = latest.at > new Date() ? new Date() : latest.at; // never trust a phone clock ahead of ours
    if (d.locationUpdatedAt && d.locationUpdatedAt >= at) return { accepted: 0, stale: true };
    await prisma.driverProfile.update({ where: { id: d.id }, data: { lat: latest.lat, lng: latest.lng, locationUpdatedAt: at, locationAccuracyM: latest.accuracy ?? null } });
    return { accepted: dto.points.length, stale: false };
  },

  /** Finished trips with what each one paid, from the wallet entries posted for it */
  async trips(userId: string, f: z.infer<typeof tripsQuerySchema>) {
    const d = await driversService.requireApproved(userId);
    const status = f.filter === 'delivered' ? ['DELIVERED' as const] : f.filter === 'returned' ? ['RETURNING' as const, 'RETURNED_TO_STORE' as const] : ['DELIVERED' as const, 'RETURNING' as const, 'RETURNED_TO_STORE' as const];
    const where = { driverId: d.id, status: { in: status } };
    const [total, rows, rate] = await Promise.all([
      prisma.deliveryJob.count({ where }),
      prisma.deliveryJob.findMany({
        where, orderBy: { updatedAt: 'desc' }, skip: (f.page - 1) * 20, take: 20,
        select: {
          id: true, reference: true, status: true, distanceKm: true, vehicleRequired: true, driverFeeUsd: true, customerFeeUsd: true, codAmountUsd: true, collateralRequiredUsd: true,
          claimedAt: true, pickedUpAt: true, deliveredAt: true, failedAt: true, returnedAt: true, failReason: true, dropoffType: true, dropoffAddress: true,
          pickupBranch: { select: { name: true, seller: { select: { businessName: true } } } },
          walletEntries: { orderBy: { createdAt: 'asc' }, select: { type: true, availableDeltaUsd: true, lockedDeltaUsd: true, earningsDeltaUsd: true, memo: true, createdAt: true } },
        },
      }),
      currencyService.getUsdToZwg(),
    ]);
    const LABEL: Record<string, string> = {
      COLLATERAL_LOCK: 'Collateral locked', COLLATERAL_RELEASE: 'Collateral released', COD_OFFSET: 'Cash you kept (taken from float)',
      DELIVERY_EARNING: 'Delivery fee earned', PENALTY: 'Penalty', ADJUSTMENT: 'Adjustment by Kuwana',
    };
    return {
      total, page: f.page, pageSize: 20, zwgPerUsd: rate ? rate.rate.toNumber() : null,
      items: rows.map((j) => {
        const addr = (j.dropoffAddress ?? {}) as Record<string, unknown>;
        const earned = j.walletEntries.reduce((a, e) => a + n(e.earningsDeltaUsd), 0);
        const floatNet = j.walletEntries.reduce((a, e) => a + n(e.availableDeltaUsd), 0);
        const t = onTime(j);
        return {
          id: j.id, reference: j.reference, status: j.status, outcome: j.status === 'DELIVERED' ? 'DELIVERED' : 'RETURNED',
          store: `${j.pickupBranch.seller.businessName} · ${j.pickupBranch.name}`, area: [addr.suburb, addr.city].filter(Boolean).join(', '),
          km: n(j.distanceKm), vehicle: j.vehicleRequired, cash: n(j.codAmountUsd) > 0,
          claimedAt: j.claimedAt, pickedUpAt: j.pickedUpAt, deliveredAt: j.deliveredAt, failedAt: j.failedAt, returnedAt: j.returnedAt, failReason: j.failReason,
          minutes: j.claimedAt && (j.deliveredAt ?? j.returnedAt) ? Math.round(((j.deliveredAt ?? j.returnedAt)!.getTime() - j.claimedAt.getTime()) / 60000) : null,
          onTime: t,
          breakdown: {
            /** The trip fee set for this distance and vehicle (zone or distance band) */
            tripFeeUsd: n(j.driverFeeUsd),
            collateralUsd: n(j.collateralRequiredUsd),
            cashCollectedUsd: n(j.codAmountUsd),
            /** Net change to withdrawable earnings and to free float from this trip */
            earnedUsd: Math.round(earned * 100) / 100,
            floatChangeUsd: Math.round(floatNet * 100) / 100,
            entries: j.walletEntries.map((e) => ({
              label: LABEL[e.type] ?? e.type, at: e.createdAt, memo: e.memo,
              earningsUsd: n(e.earningsDeltaUsd), floatUsd: n(e.availableDeltaUsd), collateralUsd: n(e.lockedDeltaUsd),
            })),
          },
        };
      }),
    };
  },
};
