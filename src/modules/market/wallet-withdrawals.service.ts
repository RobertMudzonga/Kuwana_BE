import crypto from 'crypto';
import { z } from 'zod';
import { Prisma } from '@prisma/client';
import prisma from '../../lib/prisma';
import { logger } from '../../lib/logger';
import { sendSms } from '../../lib/sms';
import { BadRequestError, NotFoundError } from '../../middleware/error.middleware';
import { zwMobile } from '../auth/auth.schema';
import { currencyService } from '../currency/currency.service';
import { ledgerService } from './ledger.service';

/**
 * Buyers cashing out store credit to mobile money. The amount leaves the wallet when requested (so it can't be
 * spent twice) and goes back if finance rejects it. Paid out through the payout queue (/control/disbursements).
 */
const Decimal = Prisma.Decimal;
export const MIN_WITHDRAWAL_USD = 1;

export const walletWithdrawalSchema = z.object({
  amountUsd: z.number().min(MIN_WITHDRAWAL_USD, `The smallest withdrawal is $${MIN_WITHDRAWAL_USD}`).max(5000).multipleOf(0.01),
  method: z.enum(['ECOCASH', 'ONEMONEY', 'INNBUCKS']),
  phone: zwMobile,
});

const reference = () => `WD${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

const dto = (w: { id: string; reference: string; amountUsd: Prisma.Decimal; method: string; phone: string; status: string; externalRef: string | null; note: string | null; createdAt: Date; handledAt: Date | null }) => ({
  id: w.id, reference: w.reference, amountUsd: w.amountUsd.toNumber(), method: w.method, phone: w.phone,
  status: w.status, externalRef: w.externalRef, note: w.note, createdAt: w.createdAt, handledAt: w.handledAt,
});

async function safeSms(to: string | null | undefined, body: string) {
  if (!to) return;
  await sendSms(to, body).catch((err) => logger.error('Withdrawal SMS failed', { err: (err as Error).message }));
}

export const walletWithdrawalsService = {
  async request(userId: string, input: z.infer<typeof walletWithdrawalSchema>) {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { phoneVerified: true } });
    if (!user?.phoneVerified) throw new BadRequestError('Verify your phone number before withdrawing');
    if (await prisma.walletWithdrawal.count({ where: { userId, status: 'REQUESTED' } })) {
      throw new BadRequestError('You already have a withdrawal being processed. Wait for it to be paid first.');
    }
    const amount = new Decimal(input.amountUsd);
    const rate = await currencyService.getUsdToZwg();
    const w = await prisma.$transaction(async (tx) => {
      const { count } = await tx.wallet.updateMany({ where: { userId, balanceUsd: { gte: amount } }, data: { balanceUsd: { decrement: amount } } });
      if (!count) throw new BadRequestError('Your wallet doesn’t have that much');
      const row = await tx.walletWithdrawal.create({ data: { reference: reference(), userId, amountUsd: amount, method: input.method, phone: input.phone } });
      await ledgerService.recordWallet(tx, { userId, deltaUsd: amount.negated(), type: 'WALLET_DEBIT', rate: rate?.rate ?? 0, memo: `Withdrawal ${row.reference} to ${input.method} ${input.phone}` });
      return row;
    });
    return dto(w);
  },

  async mine(userId: string) {
    const rows = await prisma.walletWithdrawal.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, take: 20 });
    return rows.map(dto);
  },

  async markPaid(id: string, adminId: string, externalRef: string) {
    const { count } = await prisma.walletWithdrawal.updateMany({
      where: { id, status: 'REQUESTED' },
      data: { status: 'PAID', externalRef, handledById: adminId, handledAt: new Date() },
    });
    if (!count) throw new BadRequestError('This withdrawal is not waiting to be paid');
    const w = await prisma.walletWithdrawal.findUniqueOrThrow({ where: { id } });
    await safeSms(w.phone, `Kuwana sent your $${w.amountUsd.toFixed(2)} wallet withdrawal ${w.reference} to ${w.method} (ref ${externalRef}).`);
    return dto(w);
  },

  /** Reject: the money goes back into the wallet */
  async reject(id: string, adminId: string, note: string) {
    const rate = await currencyService.getUsdToZwg();
    const w = await prisma.$transaction(async (tx) => {
      const { count } = await tx.walletWithdrawal.updateMany({
        where: { id, status: 'REQUESTED' },
        data: { status: 'REJECTED', note, handledById: adminId, handledAt: new Date() },
      });
      if (!count) throw new BadRequestError('This withdrawal can no longer be rejected');
      const row = await tx.walletWithdrawal.findUniqueOrThrow({ where: { id } });
      await tx.wallet.upsert({ where: { userId: row.userId }, update: { balanceUsd: { increment: row.amountUsd } }, create: { userId: row.userId, balanceUsd: row.amountUsd } });
      await ledgerService.recordWallet(tx, { userId: row.userId, deltaUsd: row.amountUsd, type: 'WALLET_CREDIT', rate: rate?.rate ?? 0, memo: `Withdrawal ${row.reference} returned: ${note}` });
      return row;
    });
    const phone = (await prisma.user.findUnique({ where: { id: w.userId }, select: { phone: true } }))?.phone;
    await safeSms(phone, `Kuwana couldn't pay withdrawal ${w.reference} (${note}). The $${w.amountUsd.toFixed(2)} is back in your wallet.`);
    return dto(w);
  },

  async get(id: string) {
    const w = await prisma.walletWithdrawal.findUnique({ where: { id } });
    if (!w) throw new NotFoundError('Withdrawal');
    return w;
  },
};
