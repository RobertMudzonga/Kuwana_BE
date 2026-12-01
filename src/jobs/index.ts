import { defineJob, every } from '../lib/jobs';
import { logger } from '../lib/logger';
import { ordersService } from '../modules/orders/orders.service';
import { marketCheckoutService } from '../modules/market/checkout.service';
import { storeOrdersService } from '../modules/store/store-orders.service';
import { driverJobsService } from '../modules/drivers/driver-jobs.service';
import { watchService } from '../modules/watch/watch.service';
import { pruneInbox } from '../lib/push';

/**
 * Every background job in one place. Import this module once at start-up, before startJobs().
 *
 * Escrow needs no job: store balances are derived from the ledger and delivery time (escrowHoldHours).
 */

export const JOBS = {
  expireUnpaidOrders: 'orders.expire-unpaid',
  expireOverdueMarketOrders: 'market.expire-overdue',
  /** One per store parcel: fires at its accept deadline */
  storeAcceptTimeout: 'store.accept-timeout',
  /** Catches any parcel whose timer was lost */
  storeAcceptSweep: 'store.accept-sweep',
  /** Push a ready parcel to nearby drivers; repeats with a wider radius until claimed */
  deliveryBroadcast: 'delivery.broadcast',
  /** Late parcels: escalate to admins, take back uncollected jobs */
  deliveryWatch: 'watch.deliveries',
  /** Drivers whose location went stale go offline */
  driversOffline: 'watch.drivers-offline',
  /** Poll Paynow payments whose callback never came; expire day-old ones */
  paymentSweep: 'watch.payments',
  /** Daily money reconciliation */
  moneyCheck: 'watch.money',
  /** Drop inbox notifications older than 90 days */
  pruneInbox: 'notifications.prune',
} as const;

defineJob(JOBS.expireUnpaidOrders, async () => {
  const n = await ordersService.expireUnpaidOrders();
  if (n) logger.info(`Expired ${n} unpaid order(s)`);
  return n;
});

defineJob(JOBS.expireOverdueMarketOrders, async () => {
  const n = await marketCheckoutService.expireOverdue();
  if (n) logger.info(`Expired ${n} unconfirmed marketplace order(s)`);
  return n;
});

defineJob<{ shipmentId: string }>(JOBS.storeAcceptTimeout, async ({ shipmentId }) => storeOrdersService.timeoutIfUnaccepted(shipmentId));

defineJob<{ jobId: string; round: number }>(JOBS.deliveryBroadcast, async ({ jobId, round }) => driverJobsService.broadcast(jobId, round));

defineJob(JOBS.storeAcceptSweep, async () => {
  const n = await storeOrdersService.sweepOverdue();
  if (n) logger.info(`Store SLA: ${n} unaccepted parcel(s) moved or refunded`);
  return n;
});

defineJob(JOBS.deliveryWatch, async () => {
  const r = await watchService.watchDeliveries();
  if (r.escalated || r.released) logger.info('Delivery watch', r);
  return r;
});

defineJob(JOBS.pruneInbox, async () => pruneInbox());

defineJob(JOBS.driversOffline, async () => watchService.offlineStaleDrivers());

defineJob(JOBS.paymentSweep, async () => {
  const r = await watchService.sweepPayments();
  if (r.expired) logger.info(`Payment sweep: ${r.expired} expired`, r);
  return r;
});

defineJob(JOBS.moneyCheck, async () => {
  const r = await watchService.dailyMoneyCheck();
  return { issues: r.issues };
});

every(JOBS.expireUnpaidOrders, 60_000);
every(JOBS.deliveryWatch, 2 * 60_000);
every(JOBS.driversOffline, 5 * 60_000);
every(JOBS.paymentSweep, 2 * 60_000);
every(JOBS.moneyCheck, 24 * 60 * 60_000);
every(JOBS.pruneInbox, 24 * 60 * 60_000);
every(JOBS.storeAcceptSweep, 60_000);
every(JOBS.expireOverdueMarketOrders, 60_000);
