/**
 * One payout queue for everything Kuwana owes out:
 *   SELLER   store payouts (bank or EcoCash merchant)
 *   DRIVER   driver float / earnings withdrawals (mobile money)
 *   BUYER    buyer wallet withdrawals (mobile money)
 *
 * Finance pays them in bulk (export CSV → upload to the bank or EcoCash bulk-payment portal → record the
 * references) or one by one. A payout provider can be plugged in (PAYOUT_PROVIDER) to send them directly;
 * until one is connected, "Send" is unavailable and everything goes through the manual flow.
 */
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import prisma from '../../lib/prisma';
import { env } from '../../config/env';
import { logger } from '../../lib/logger';
import { BadRequestError } from '../../middleware/error.middleware';
import { payoutsService } from '../merchant/payouts.service';
import { driversService } from '../drivers/drivers.service';
import { walletWithdrawalsService } from '../market/wallet-withdrawals.service';

export type PayeeKind = 'SELLER' | 'DRIVER' | 'BUYER';

export interface Disbursement {
  kind: PayeeKind;
  id: string;
  reference: string;
  payee: string;
  phone: string | null;
  amountUsd: number;
  /** What actually leaves the account, in `currency` (ZiG store payouts are converted at request time) */
  amount: number;
  currency: 'USD' | 'ZWG';
  method: string;
  /** Account or mobile number to pay */
  destination: string;
  status: string;
  createdAt: Date;
  /** Store payouts frozen by an admin hold can't be paid */
  onHold: boolean;
}

// ── Provider slot ──────────────────────────────────────────

export interface PayoutRequest { reference: string; amount: number; currency: 'USD' | 'ZWG'; method: string; destination: string; payee: string }
export interface PayoutResult { status: 'PAID' | 'PENDING' | 'FAILED'; externalRef?: string; failureReason?: string }
export interface PayoutProvider {
  name: string;
  /** Which payout methods this provider can send */
  supports(method: string): boolean;
  send(req: PayoutRequest): Promise<PayoutResult>;
}

/** No provider connected: everything is paid by hand and recorded */
const manualProvider: PayoutProvider = {
  name: 'manual',
  supports: () => false,
  send: async () => ({ status: 'FAILED', failureReason: 'No payout provider is connected' }),
};

let providerOverride: PayoutProvider | null = null;
/** Tests (and a future provider module) can register a provider */
export function setPayoutProvider(p: PayoutProvider | null) { providerOverride = p; }
export function payoutProvider(): PayoutProvider {
  if (providerOverride) return providerOverride;
  if (env.PAYOUT_PROVIDER !== 'manual') logger.warn(`PAYOUT_PROVIDER=${env.PAYOUT_PROVIDER} has no implementation yet; using manual payouts`);
  return manualProvider;
}

// ── Queue ──────────────────────────────────────────────────

const destinationText = (d: Prisma.JsonValue): string => {
  if (!d || typeof d !== 'object' || Array.isArray(d)) return String(d ?? '');
  const o = d as Record<string, unknown>;
  return [o.bankName, o.accountName, o.accountNumber, o.branch, o.phone, o.merchantCode].filter(Boolean).join(' · ');
};

export const disbursementActionSchema = z.object({ kind: z.enum(['SELLER', 'DRIVER', 'BUYER']) });
export const paidSchema = disbursementActionSchema.extend({ externalRef: z.string().trim().min(3, 'Enter the payment reference').max(100) });
export const rejectSchema = disbursementActionSchema.extend({ note: z.string().trim().min(3, 'Say why').max(300) });

export const disbursementsService = {
  async pending(): Promise<Disbursement[]> {
    const [payouts, driverW, buyerW] = await Promise.all([
      prisma.payout.findMany({ where: { status: { in: ['REQUESTED', 'APPROVED'] } }, include: { seller: { select: { businessName: true, phone: true, payoutHoldAt: true } } }, orderBy: { createdAt: 'asc' } }),
      prisma.driverWithdrawal.findMany({ where: { status: 'REQUESTED' }, include: { driver: { select: { user: { select: { phone: true, profile: { select: { fullName: true } } } } } } }, orderBy: { createdAt: 'asc' } }),
      prisma.walletWithdrawal.findMany({ where: { status: 'REQUESTED' }, orderBy: { createdAt: 'asc' } }),
    ]);
    const buyers = await prisma.userProfile.findMany({ where: { userId: { in: buyerW.map((w) => w.userId) } }, select: { userId: true, fullName: true } });

    const rows: Disbursement[] = [
      ...payouts.map((p) => ({
        kind: 'SELLER' as const, id: p.id, reference: p.reference, payee: p.seller.businessName, phone: p.seller.phone,
        amountUsd: p.amountUsd.toNumber(), amount: p.amountTx.toNumber(), currency: p.currency as 'USD' | 'ZWG',
        method: p.method, destination: destinationText(p.destination), status: p.status, createdAt: p.createdAt, onHold: !!p.seller.payoutHoldAt,
      })),
      ...driverW.map((w) => {
        const phone = (w.destination as { phone?: string } | null)?.phone ?? w.driver.user.phone;
        return {
          kind: 'DRIVER' as const, id: w.id, reference: `DW${w.id.slice(0, 8).toUpperCase()}`, payee: w.driver.user.profile?.fullName ?? 'Driver', phone,
          amountUsd: w.amountUsd.toNumber(), amount: w.amountUsd.toNumber(), currency: 'USD' as const,
          method: w.method, destination: phone ?? destinationText(w.destination), status: w.status, createdAt: w.createdAt, onHold: false,
        };
      }),
      ...buyerW.map((w) => ({
        kind: 'BUYER' as const, id: w.id, reference: w.reference, payee: buyers.find((b) => b.userId === w.userId)?.fullName ?? 'Buyer', phone: w.phone,
        amountUsd: w.amountUsd.toNumber(), amount: w.amountUsd.toNumber(), currency: 'USD' as const,
        method: w.method, destination: w.phone, status: w.status, createdAt: w.createdAt, onHold: false,
      })),
    ];
    return rows.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  },

  async summary() {
    const rows = await this.pending();
    const provider = payoutProvider();
    const total = (k?: PayeeKind) => rows.filter((r) => !k || r.kind === k).reduce((n, r) => n + r.amountUsd, 0);
    return {
      provider: { name: provider.name, connected: provider.name !== 'manual' },
      totals: { allUsd: total(), sellerUsd: total('SELLER'), driverUsd: total('DRIVER'), buyerUsd: total('BUYER') },
      rows: rows.map((r) => ({ ...r, canSend: !r.onHold && provider.supports(r.method) })),
    };
  },

  /** CSV for a bank or EcoCash bulk-payment upload; held payouts are left out */
  async csv(): Promise<string> {
    const rows = (await this.pending()).filter((r) => !r.onHold);
    const esc = (v: string | number) => {
      const s = String(v);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const header = ['Reference', 'Type', 'Payee', 'Method', 'Destination', 'Currency', 'Amount', 'Amount (USD)', 'Requested'];
    const lines = rows.map((r) => [r.reference, r.kind.toLowerCase(), r.payee, r.method, r.destination, r.currency, r.amount.toFixed(2), r.amountUsd.toFixed(2), r.createdAt.toISOString().slice(0, 10)].map(esc).join(','));
    return [header.join(','), ...lines].join('\n') + '\n';
  },

  async markPaid(kind: PayeeKind, id: string, adminId: string, externalRef: string) {
    if (kind === 'SELLER') return payoutsService.markPaid(id, adminId, externalRef);
    if (kind === 'DRIVER') return driversService.markWithdrawalPaid(adminId, id, externalRef);
    return walletWithdrawalsService.markPaid(id, adminId, externalRef);
  },

  async reject(kind: PayeeKind, id: string, adminId: string, note: string) {
    if (kind === 'SELLER') return payoutsService.reject(id, adminId, note);
    if (kind === 'DRIVER') return driversService.rejectWithdrawal(adminId, id, note);
    return walletWithdrawalsService.reject(id, adminId, note);
  },

  /** Send one payout through the connected provider; records it as paid when the provider confirms */
  async send(kind: PayeeKind, id: string, adminId: string) {
    const provider = payoutProvider();
    const row = (await this.pending()).find((r) => r.kind === kind && r.id === id);
    if (!row) throw new BadRequestError('This payout is not waiting to be paid');
    if (row.onHold) throw new BadRequestError('This store’s payouts are on hold');
    if (!provider.supports(row.method)) throw new BadRequestError(provider.name === 'manual' ? 'No payout provider is connected yet: pay it by hand and record the reference' : `${provider.name} can’t send ${row.method} payouts`);
    const result = await provider.send({ reference: row.reference, amount: row.amount, currency: row.currency, method: row.method, destination: row.destination, payee: row.payee });
    if (result.status === 'PAID' && result.externalRef) return { status: 'PAID' as const, payout: await this.markPaid(kind, id, adminId, result.externalRef) };
    if (result.status === 'FAILED') throw new BadRequestError(`Payout failed: ${result.failureReason ?? 'unknown error'}`);
    return { status: 'PENDING' as const };
  },
};
