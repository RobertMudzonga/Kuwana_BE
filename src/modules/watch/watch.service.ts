/**
 * The background watch: keeps parcels and money from getting stuck when nobody is looking.
 *
 *   drivers     go offline automatically when their location goes stale
 *   deliveries  late parcels are escalated to admins once; a claimed job nobody collects is taken back
 *   payments    Paynow payments whose result callback never arrived are polled, and expired after a day
 *   money       a daily reconciliation of wallets, payments, refunds, cash and payouts
 */
import { Prisma } from '@prisma/client';
import prisma from '../../lib/prisma';
import { logger } from '../../lib/logger';
import { sendPushToRole, sendPushToUsers } from '../../lib/push';
import { LOCATION_FRESH_MS } from '../drivers/drivers.service';
import { driverJobsService } from '../drivers/driver-jobs.service';
import { dispatchService, DISPATCH_THRESHOLDS } from '../control/dispatch.service';
import { paymentsService } from '../payments/payments.service';
import { creditLatePayment } from '../market/checkout.service';
import { NotFoundError, BadRequestError } from '../../middleware/error.middleware';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

export const WATCH_RULES = {
  /** A late parcel is escalated to admins once it is this many minutes past its stage limit */
  escalateAfterLateMinutes: 15,
  /** A claimed job not collected within pickupMinutes + this is taken off the driver and re-offered */
  autoReleaseAfterLateMinutes: 15,
  /** Paynow payments are polled from this age… */
  pollPaymentsAfterMs: 90_000,
  /** …and given up on (marked failed) after this */
  expirePaymentsAfterMs: DAY,
  paymentsPerSweep: 25,
  codOutstandingAfterMs: DAY,
  payoutWaitingAfterMs: 3 * DAY,
  withdrawalWaitingAfterMs: 2 * DAY,
};

/** 45 → "45 min", 130 → "2 h 10 min", 14440 → "10 days" */
export function formatLate(minutes: number): string {
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ''}`;
  const days = Math.floor(minutes / (24 * 60));
  return `${days} day${days === 1 ? '' : 's'}`;
}

const REASON_TEXT: Record<string, string> = {
  STORE_NOT_ACCEPTED: 'store hasn’t accepted it',
  STORE_NOT_PACKED: 'store hasn’t packed it',
  NO_DRIVER: 'no driver has taken it',
  PICKUP_LATE: 'driver hasn’t collected it',
  DELIVERY_LATE: 'delivery is running late',
  RETURN_LATE: 'failed parcel isn’t back at the store',
};

/** Open an alert unless one is already open for this subject and reason. True when a new one was opened. */
async function raise(kind: 'DELIVERY' | 'MONEY', subjectId: string, reason: string, message: string): Promise<boolean> {
  const open = await prisma.opsAlert.findFirst({ where: { subjectId, reason, resolvedAt: null }, select: { id: true } });
  if (open) return false;
  await prisma.opsAlert.create({ data: { kind, subjectId, reason, message } });
  return true;
}

export const watchService = {
  // ── Drivers ─────────────────────────────────────────────

  /** Online drivers whose location hasn't updated recently (app closed, phone off) and who carry nothing */
  async offlineStaleDrivers(now = new Date()): Promise<number> {
    const stale = await prisma.driverProfile.findMany({
      where: {
        isOnline: true,
        OR: [{ locationUpdatedAt: null }, { locationUpdatedAt: { lt: new Date(now.getTime() - LOCATION_FRESH_MS) } }],
        jobs: { none: { status: { in: ['CLAIMED', 'IN_TRANSIT', 'RETURNING'] } } },
      },
      select: { id: true, userId: true },
    });
    if (!stale.length) return 0;
    await prisma.driverProfile.updateMany({ where: { id: { in: stale.map((d) => d.id) } }, data: { isOnline: false } });
    await sendPushToUsers(stale.map((d) => d.userId), {
      title: 'You’re offline',
      body: 'We haven’t had your location for a while. Open Kuwana and go online to get jobs again.',
      data: { type: 'DELIVERY_JOB' },
    });
    return stale.length;
  },

  // ── Deliveries ──────────────────────────────────────────

  /**
   * Late parcels from the dispatch board: alert admins once per parcel and reason; take uncollected jobs back
   * from their driver and re-offer them; resolve alerts whose parcel has moved on.
   */
  async watchDeliveries(now = new Date()): Promise<{ escalated: number; released: number; resolved: number }> {
    const { late } = await dispatchService.board(now);
    let escalated = 0;
    let released = 0;
    const lateKeys = new Set(late.map((p) => `${p.shipmentId}:${p.reason}`));

    for (const p of late) {
      if (p.reason === 'PICKUP_LATE' && p.job && p.minutesLate >= WATCH_RULES.autoReleaseAfterLateMinutes) {
        try {
          await driverJobsService.adminRelease(p.job.id, `not collected within ${DISPATCH_THRESHOLDS.pickupMinutes + WATCH_RULES.autoReleaseAfterLateMinutes} minutes`);
          released++;
          logger.warn('Uncollected job taken back from driver', { jobId: p.job.id, driverId: p.driver?.id });
          continue;
        } catch (err) {
          logger.error('Auto-release failed', { jobId: p.job.id, err: (err as Error).message });
        }
      }
      if (p.minutesLate < WATCH_RULES.escalateAfterLateMinutes) continue;
      const message = `Parcel ${p.reference}: ${REASON_TEXT[p.reason]} (${formatLate(p.minutesLate)} late)${p.store ? ` · ${p.store.name}` : ''}`;
      if (await raise('DELIVERY', p.shipmentId, p.reason, message)) {
        escalated++;
        await sendPushToRole('ADMIN', { title: 'Parcel needs attention', body: message, data: { type: 'OPS_ALERT' } });
      }
    }

    // Parcels that are no longer late for that reason
    const open = await prisma.opsAlert.findMany({ where: { kind: 'DELIVERY', resolvedAt: null }, select: { id: true, subjectId: true, reason: true } });
    const cleared = open.filter((a) => !lateKeys.has(`${a.subjectId}:${a.reason}`)).map((a) => a.id);
    if (cleared.length) await prisma.opsAlert.updateMany({ where: { id: { in: cleared } }, data: { resolvedAt: now } });

    return { escalated, released, resolved: cleared.length };
  },

  // ── Payments ────────────────────────────────────────────

  /** Poll pending Paynow payments (lost callbacks), and give up on ones older than a day */
  async sweepPayments(now = new Date()): Promise<{ polled: number; expired: number }> {
    const pending = await prisma.payment.findMany({
      where: {
        status: 'PROCESSING',
        pollUrl: { not: null },
        createdAt: { lte: new Date(now.getTime() - WATCH_RULES.pollPaymentsAfterMs), gte: new Date(now.getTime() - WATCH_RULES.expirePaymentsAfterMs) },
      },
      orderBy: { updatedAt: 'asc' },
      take: WATCH_RULES.paymentsPerSweep,
      select: { id: true, checkoutRef: true },
    });
    for (const p of pending) {
      await paymentsService.pollPendingPayment(p.checkoutRef);
      // Rotate through the queue: a payment that's still pending goes to the back
      await prisma.payment.updateMany({ where: { id: p.id, status: 'PROCESSING' }, data: { updatedAt: now } });
    }

    const abandoned = await prisma.payment.findMany({
      where: { status: { in: ['PENDING', 'PROCESSING'] }, createdAt: { lt: new Date(now.getTime() - WATCH_RULES.expirePaymentsAfterMs) } },
      take: 100,
      select: { id: true, checkoutRef: true, pollUrl: true },
    });
    let expired = 0;
    for (const p of abandoned) {
      if (p.pollUrl) await paymentsService.pollPendingPayment(p.checkoutRef);
      const still = await prisma.payment.findUnique({ where: { id: p.id }, select: { status: true } });
      if (still && (still.status === 'PENDING' || still.status === 'PROCESSING')) {
        await paymentsService.markFailed(p.id, 'expired');
        expired++;
      }
    }
    return { polled: pending.length, expired };
  },

  // ── Money reconciliation ────────────────────────────────

  /**
   * Every check that money adds up and nothing is stuck. Read-only, except that payments which arrived after
   * their order was cancelled are credited to the buyer's wallet (the same thing the payment callback does).
   */
  async reconcile(now = new Date(), opts: { fix?: boolean } = {}) {
    // 1. Payments that landed after their order was cancelled, still not credited
    const latePaid = await prisma.$queryRaw<{ payment_id: string; order_id: string; reference: string; amount: Prisma.Decimal; currency: string }[]>`
      SELECT p.id AS payment_id, o.id AS order_id, o.reference, p.amount, p.currency
      FROM payments p JOIN market_orders o ON o.id = p.checkout_ref
      WHERE p.purpose = 'MARKET_ORDER' AND p.status = 'SUCCEEDED' AND o.status = 'CANCELLED'
        AND o.cancelled_at IS NOT NULL AND p.updated_at > o.cancelled_at
        AND NOT EXISTS (SELECT 1 FROM ledger_entries l WHERE l.payment_id = p.id AND l.type = 'WALLET_CREDIT')`;
    let latePaidFixed = 0;
    if (opts.fix) {
      for (const r of latePaid) {
        await prisma.$transaction(async (tx) => {
          const order = await tx.marketOrder.findUniqueOrThrow({ where: { id: r.order_id }, select: { id: true, userId: true, lockedExchangeRate: true } });
          if (await creditLatePayment(tx, order, { id: r.payment_id, amount: new Prisma.Decimal(r.amount), currency: r.currency })) latePaidFixed++;
        });
      }
    }

    // 2. Buyer wallets that don't match the ledger
    const walletDrift = await prisma.$queryRaw<{ user_id: string; balance: Prisma.Decimal; ledger: Prisma.Decimal }[]>`
      SELECT w.user_id, w.balance_usd AS balance, COALESCE(SUM(l.wallet_delta_usd), 0) AS ledger
      FROM wallets w LEFT JOIN ledger_entries l ON l.user_id = w.user_id
      GROUP BY w.user_id, w.balance_usd
      HAVING w.balance_usd <> COALESCE(SUM(l.wallet_delta_usd), 0)
      LIMIT 50`;

    // 3. Driver wallets that don't match their entries
    const driverDrift = await prisma.$queryRaw<{ driver_id: string; available: Prisma.Decimal; locked: Prisma.Decimal; earnings: Prisma.Decimal; e_available: Prisma.Decimal; e_locked: Prisma.Decimal; e_earnings: Prisma.Decimal }[]>`
      SELECT w.driver_id, w.available_float_usd AS available, w.locked_float_usd AS locked, w.withdrawable_earnings_usd AS earnings,
             COALESCE(SUM(e.available_delta_usd), 0) AS e_available, COALESCE(SUM(e.locked_delta_usd), 0) AS e_locked, COALESCE(SUM(e.earnings_delta_usd), 0) AS e_earnings
      FROM driver_wallets w LEFT JOIN driver_wallet_entries e ON e.driver_id = w.driver_id
      GROUP BY w.driver_id
      HAVING w.available_float_usd <> COALESCE(SUM(e.available_delta_usd), 0)
          OR w.locked_float_usd <> COALESCE(SUM(e.locked_delta_usd), 0)
          OR w.withdrawable_earnings_usd <> COALESCE(SUM(e.earnings_delta_usd), 0)
      LIMIT 50`;

    // 4. A successful payment the order doesn't know about
    const unappliedPayments = await prisma.$queryRaw<{ payment_id: string; reference: string; amount: Prisma.Decimal; currency: string; order_status: string }[]>`
      SELECT p.id AS payment_id, o.reference, p.amount, p.currency, o.status::text AS order_status
      FROM payments p JOIN market_orders o ON o.id = p.checkout_ref
      WHERE p.purpose = 'MARKET_ORDER' AND p.status = 'SUCCEEDED'
        AND o.payment_status IN ('UNPAID', 'FAILED')
      LIMIT 50`;

    // 5. Payments still pending after a day (the sweep should have closed these)
    const stuckPayments = await prisma.payment.findMany({
      where: { status: { in: ['PENDING', 'PROCESSING'] }, createdAt: { lt: new Date(now.getTime() - WATCH_RULES.expirePaymentsAfterMs) } },
      select: { id: true, checkoutRef: true, amount: true, currency: true, purpose: true, createdAt: true },
      take: 50,
    });

    // 6. Refunds that must be paid by hand (Paynow has no refund API)
    const manualRefunds = await prisma.returnRequest.findMany({
      where: { refundManual: true, manualRefundPaidAt: null },
      select: { id: true, reference: true, refundUsd: true, createdAt: true, order: { select: { reference: true, paymentMethod: true } }, user: { select: { phone: true, profile: { select: { fullName: true } } } } },
      orderBy: { createdAt: 'asc' },
      take: 50,
    });

    // 7. Cash on delivery not handed in, or counted short
    const codOutstanding = await prisma.codRemittance.findMany({
      where: {
        OR: [
          { status: 'COLLECTED', collectedAt: { lt: new Date(now.getTime() - WATCH_RULES.codOutstandingAfterMs) } },
          { status: 'DISCREPANCY' },
        ],
      },
      select: { id: true, status: true, currency: true, expectedAmount: true, collectedAmount: true, collectedAt: true, collector: { select: { phone: true, profile: { select: { fullName: true } } } } },
      take: 50,
    });

    // 8. Payouts and withdrawals waiting too long
    const payoutsWaiting = await prisma.payout.findMany({
      where: { status: { in: ['REQUESTED', 'APPROVED'] }, createdAt: { lt: new Date(now.getTime() - WATCH_RULES.payoutWaitingAfterMs) } },
      select: { id: true, reference: true, amountUsd: true, status: true, createdAt: true, seller: { select: { businessName: true } } },
      take: 50,
    });
    const buyerWithdrawalsWaiting = await prisma.walletWithdrawal.findMany({
      where: { status: 'REQUESTED', createdAt: { lt: new Date(now.getTime() - WATCH_RULES.withdrawalWaitingAfterMs) } },
      select: { id: true, reference: true, amountUsd: true, phone: true },
      take: 50,
    });
    const withdrawalsWaiting = await prisma.driverWithdrawal.findMany({
      where: { status: 'REQUESTED', createdAt: { lt: new Date(now.getTime() - WATCH_RULES.withdrawalWaitingAfterMs) } },
      select: { id: true, amountUsd: true, createdAt: true, driver: { select: { user: { select: { profile: { select: { fullName: true } } } } } } },
      take: 50,
    });

    const sum = (xs: (Prisma.Decimal | number | null)[]) => xs.reduce<number>((a, x) => a + Number(x ?? 0), 0);
    const checks = [
      {
        key: 'late-payments', severity: 'high' as const,
        label: 'Paid after the order was cancelled',
        hint: opts.fix ? 'Credited to the buyer’s wallet automatically' : 'Credited to the buyer’s wallet by the daily check',
        count: latePaid.length - latePaidFixed,
        items: latePaid.slice(0, 50).map((r) => ({ id: r.payment_id, title: `Order ${r.reference}`, detail: `${Number(r.amount).toFixed(2)} ${r.currency}` })),
      },
      {
        key: 'unapplied-payments', severity: 'high' as const,
        label: 'Payment succeeded but the order shows unpaid',
        hint: 'Check the payment in Paynow and the order; this should never happen',
        count: unappliedPayments.length,
        items: unappliedPayments.map((r) => ({ id: r.payment_id, title: `Order ${r.reference} (${r.order_status.toLowerCase()})`, detail: `${Number(r.amount).toFixed(2)} ${r.currency}` })),
      },
      {
        key: 'wallet-drift', severity: 'high' as const,
        label: 'Buyer wallet doesn’t match the ledger',
        hint: 'A balance was changed without a ledger entry',
        count: walletDrift.length,
        items: walletDrift.map((r) => ({ id: r.user_id, title: `User ${r.user_id.slice(0, 8)}`, detail: `wallet $${Number(r.balance).toFixed(2)} · ledger $${Number(r.ledger).toFixed(2)}` })),
      },
      {
        key: 'driver-wallet-drift', severity: 'high' as const,
        label: 'Driver wallet doesn’t match its history',
        hint: 'A float or earnings balance was changed without an entry',
        count: driverDrift.length,
        items: driverDrift.map((r) => ({
          id: r.driver_id, title: `Driver ${r.driver_id.slice(0, 8)}`,
          detail: `float $${Number(r.available).toFixed(2)}/${Number(r.e_available).toFixed(2)} · locked $${Number(r.locked).toFixed(2)}/${Number(r.e_locked).toFixed(2)} · earnings $${Number(r.earnings).toFixed(2)}/${Number(r.e_earnings).toFixed(2)}`,
        })),
      },
      {
        key: 'manual-refunds', severity: 'medium' as const,
        label: 'Refunds to pay by hand',
        hint: 'Send the money (e.g. EcoCash), then record the reference here',
        count: manualRefunds.length, amountUsd: sum(manualRefunds.map((r) => r.refundUsd)),
        items: manualRefunds.map((r) => ({
          id: r.id, title: `Return ${r.reference} · order ${r.order.reference}`,
          detail: `$${Number(r.refundUsd ?? 0).toFixed(2)} to ${r.user.profile?.fullName ?? 'buyer'}${r.user.phone ? ` (${r.user.phone})` : ''} · ${r.order.paymentMethod}`,
          action: 'MARK_REFUND_PAID' as const,
        })),
      },
      {
        key: 'cod-outstanding', severity: 'medium' as const,
        label: 'Cash on delivery not handed in or counted short',
        hint: 'Cash older than a day still with a driver or agent, or a count that didn’t match',
        count: codOutstanding.length,
        items: codOutstanding.map((r) => ({
          id: r.id, title: `${r.collector.profile?.fullName ?? 'Collector'} · ${r.status === 'DISCREPANCY' ? 'counted short' : 'not handed in'}`,
          detail: `expected ${Number(r.expectedAmount).toFixed(2)} ${r.currency}${r.collectedAmount != null ? ` · counted ${Number(r.collectedAmount).toFixed(2)}` : ''}`,
        })),
      },
      {
        key: 'payouts-waiting', severity: 'medium' as const,
        label: 'Store payouts waiting more than 3 days',
        hint: 'Approve and pay them in Seller payouts',
        count: payoutsWaiting.length, amountUsd: sum(payoutsWaiting.map((p) => p.amountUsd)),
        items: payoutsWaiting.map((p) => ({ id: p.id, title: `${p.seller.businessName} · ${p.reference}`, detail: `$${Number(p.amountUsd).toFixed(2)} · ${p.status.toLowerCase()}` })),
      },
      {
        key: 'withdrawals-waiting', severity: 'medium' as const,
        label: 'Withdrawals waiting more than 2 days',
        hint: 'Pay them in the payout queue',
        count: withdrawalsWaiting.length + buyerWithdrawalsWaiting.length,
        amountUsd: sum([...withdrawalsWaiting, ...buyerWithdrawalsWaiting].map((w) => w.amountUsd)),
        items: [
          ...withdrawalsWaiting.map((w) => ({ id: w.id, title: `Driver · ${w.driver.user.profile?.fullName ?? 'Driver'}`, detail: `$${Number(w.amountUsd).toFixed(2)}` })),
          ...buyerWithdrawalsWaiting.map((w) => ({ id: w.id, title: `Buyer · ${w.reference}`, detail: `$${Number(w.amountUsd).toFixed(2)} to ${w.phone}` })),
        ],
      },
      {
        key: 'stuck-payments', severity: 'low' as const,
        label: 'Payments pending for more than a day',
        hint: 'Closed automatically by the payment sweep',
        count: stuckPayments.length,
        items: stuckPayments.map((p) => ({ id: p.id, title: `${p.purpose.toLowerCase().replace('_', ' ')} payment`, detail: `${Number(p.amount).toFixed(2)} ${p.currency}` })),
      },
    ];
    return { generatedAt: now, issues: checks.reduce((n, c) => n + c.count, 0), checks };
  },

  /** Daily: run the reconciliation (crediting late payments) and tell admins if anything needs them */
  async dailyMoneyCheck(now = new Date()) {
    const report = await this.reconcile(now, { fix: true });
    const needing = report.checks.filter((c) => c.count > 0 && c.key !== 'stuck-payments');
    if (needing.length) {
      const summary = needing.map((c) => `${c.count} ${c.label.toLowerCase()}`).join(' · ');
      const day = now.toISOString().slice(0, 10);
      if (await raise('MONEY', `daily:${day}`, 'RECONCILIATION', summary)) {
        await sendPushToRole('ADMIN', { title: 'Money check: items need attention', body: summary.slice(0, 180), data: { type: 'OPS_ALERT' } });
      }
      logger.warn('Daily money check found issues', { summary });
    }
    return report;
  },

  /** Finance paid a manual refund (outside Kuwana): record the reference so it leaves the list */
  async markManualRefundPaid(returnId: string, adminId: string, reference: string) {
    const r = await prisma.returnRequest.findUnique({ where: { id: returnId }, select: { refundManual: true, manualRefundPaidAt: true } });
    if (!r) throw new NotFoundError('Return');
    if (!r.refundManual) throw new BadRequestError('This refund was paid automatically');
    if (r.manualRefundPaidAt) throw new BadRequestError('This refund is already marked as paid');
    return prisma.returnRequest.update({
      where: { id: returnId },
      data: { manualRefundRef: reference, manualRefundPaidAt: new Date(), manualRefundPaidBy: adminId },
      select: { id: true, reference: true, manualRefundRef: true, manualRefundPaidAt: true },
    });
  },

  /** Open alerts, newest first (for the admin screen) */
  async openAlerts() {
    return prisma.opsAlert.findMany({ where: { resolvedAt: null }, orderBy: { createdAt: 'desc' }, take: 100 });
  },
};
