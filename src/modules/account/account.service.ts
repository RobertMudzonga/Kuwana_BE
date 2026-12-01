import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { Prisma } from '@prisma/client';
import prisma from '../../lib/prisma';
import { forgetAccountStatus } from '../../middleware/auth.middleware';
import { AppError, BadRequestError, NotFoundError } from '../../middleware/error.middleware';
import { sellerBalances } from '../merchant/earnings.service';
import { logger } from '../../lib/logger';

const ZERO = new Prisma.Decimal(0);
const usd = (d: Prisma.Decimal) => `$${d.toFixed(2)}`;

const OPEN_MARKET_ORDER = ['PENDING_PAYMENT', 'AWAITING_COD_OTP', 'AWAITING_DEPOSIT', 'CONFIRMED'] as const;
const OPEN_LEGACY_ORDER = ['PENDING_PAYMENT', 'PLACED', 'ACCEPTED', 'PREPARING', 'READY', 'OUT_FOR_DELIVERY'] as const;
const OPEN_SHIPMENT = ['PENDING', 'PROCESSING', 'PACKED', 'DISPATCHED', 'OUT_FOR_DELIVERY', 'READY_FOR_COLLECTION'] as const;
const ACTIVE_JOB = ['CLAIMED', 'IN_TRANSIT', 'RETURNING'] as const;

export interface DeletionCheck {
  canDelete: boolean;
  /** Plain-language reasons the account can't be deleted yet, each with what to do */
  blockers: string[];
}

/**
 * Account deletion (Google Play / App Store requirement, and the right to erasure under Zimbabwe's
 * Cyber and Data Protection Act).
 *
 * Money and parcels in flight have to be settled first, so the check refuses while any are open.
 * Deletion then erases personal data and closes the account; orders, payments and ledger entries are
 * kept (with the name removed) because tax and payment records must be retained.
 */
export class AccountService {
  async check(userId: string): Promise<DeletionCheck> {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { wallet: true, sellerProfile: true, driverProfile: { include: { wallet: true } }, provider: true },
    });
    if (!user || user.status === 'DELETED') throw new NotFoundError('Account');

    const blockers: string[] = [];
    if (user.role === 'ADMIN') blockers.push('Admin accounts can’t be deleted from the app. Ask another admin to remove your access.');

    const [openOrders, openLegacy] = await Promise.all([
      prisma.marketOrder.count({ where: { userId, status: { in: [...OPEN_MARKET_ORDER] } } }),
      prisma.order.count({ where: { userId, status: { in: [...OPEN_LEGACY_ORDER] } } }),
    ]);
    if (openOrders + openLegacy > 0) {
      blockers.push(`You have ${openOrders + openLegacy} order${openOrders + openLegacy === 1 ? '' : 's'} in progress. Wait until they’re delivered, or cancel them.`);
    }

    const walletUsd = user.wallet?.balanceUsd ?? ZERO;
    if (walletUsd.gt(0)) blockers.push(`You have ${usd(walletUsd)} store credit. Spend it, or withdraw it to mobile money from your wallet.`);

    if (await prisma.walletWithdrawal.count({ where: { userId, status: 'REQUESTED' } })) blockers.push('A wallet withdrawal is still being paid out to you.');

    if (user.sellerProfile) {
      const sellerId = user.sellerProfile.id;
      const [b, openParcels] = await Promise.all([
        sellerBalances(sellerId),
        prisma.shipment.count({ where: { sellerId, status: { in: [...OPEN_SHIPMENT] } } }),
      ]);
      if (openParcels > 0) blockers.push(`Your store has ${openParcels} parcel${openParcels === 1 ? '' : 's'} still being fulfilled.`);
      const owed = b.availableUsd.plus(b.pendingUsd).plus(b.inPayoutUsd);
      if (owed.gt(0)) blockers.push(`Your store has ${usd(owed)} in earnings not yet paid out. Request a payout first; earnings in escrow become available after the hold period.`);
    }

    if (user.driverProfile) {
      const w = user.driverProfile.wallet;
      const activeJobs = await prisma.deliveryJob.count({ where: { driverId: user.driverProfile.id, status: { in: [...ACTIVE_JOB] } } });
      if (activeJobs > 0) blockers.push(`You have ${activeJobs} delivery job${activeJobs === 1 ? '' : 's'} in hand. Finish or return them first.`);
      const money = (w?.availableFloatUsd ?? ZERO).plus(w?.lockedFloatUsd ?? ZERO).plus(w?.withdrawableEarningsUsd ?? ZERO);
      if (money.gt(0)) blockers.push(`Your driver wallet holds ${usd(money)}. Withdraw your float and earnings first.`);
      const pendingWithdrawals = await prisma.driverWithdrawal.count({ where: { driverId: user.driverProfile.id, status: 'REQUESTED' } });
      if (pendingWithdrawals > 0) blockers.push('You have a driver withdrawal still being processed.');
    }

    return { canDelete: blockers.length === 0, blockers };
  }

  /** Verify the password, re-check, then erase personal data and close the account */
  async deleteAccount(userId: string, password: string): Promise<void> {
    const user = await prisma.user.findUnique({ where: { id: userId }, include: { sellerProfile: true, driverProfile: true, provider: true } });
    if (!user || user.status === 'DELETED') throw new NotFoundError('Account');
    if (!(await bcrypt.compare(password, user.passwordHash))) throw new BadRequestError('Your password is incorrect');

    const { canDelete, blockers } = await this.check(userId);
    if (!canDelete) throw new AppError(blockers.join(' '), 409);

    const now = new Date();
    const unusablePassword = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 4);

    await prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: userId },
        data: {
          status: 'DELETED',
          deletedAt: now,
          email: `deleted-${userId}@deleted.kuwana.invalid`,
          phone: null,
          phoneVerified: false,
          emailVerified: false,
          passwordHash: unusablePassword,
          hubId: null,
          pickupPointId: null,
          storeBranchId: null,
        },
      });
      await tx.userProfile.updateMany({ where: { userId }, data: { fullName: 'Deleted user', avatarUrl: null, address: null, city: null } });

      await tx.refreshToken.deleteMany({ where: { userId } });
      await tx.device.deleteMany({ where: { userId } });
      await tx.address.deleteMany({ where: { userId } });
      await tx.favourite.deleteMany({ where: { userId } });
      await tx.phoneVerification.deleteMany({ where: { userId } });
      await tx.passwordResetToken.deleteMany({ where: { userId } });

      if (user.sellerProfile) {
        const sellerId = user.sellerProfile.id;
        await tx.offer.updateMany({ where: { sellerId }, data: { isActive: false } });
        await tx.storeBranch.updateMany({ where: { sellerId }, data: { isActive: false, isPaused: true } });
        await tx.sellerProfile.update({ where: { id: sellerId }, data: { phone: null, taxNumber: null, description: null } });
      }
      if (user.driverProfile) {
        await tx.driverProfile.update({
          where: { id: user.driverProfile.id },
          data: {
            isOnline: false,
            kycStatus: 'SUSPENDED',
            licenseNumber: null,
            vehicleReg: null,
            idDocUrl: null,
            licenseDocUrl: null,
            selfieUrl: null,
            rejectionNote: 'Account deleted by the driver',
          },
        });
      }
      if (user.provider) {
        await tx.provider.update({ where: { id: user.provider.id }, data: { isOpen: false, phone: null, address: null, website: null } });
      }
    });

    forgetAccountStatus(userId);
    logger.info('Account deleted', { userId, role: user.role });
  }

  /** For the web deletion page: sign in by email and password, then delete */
  async deleteByCredentials(email: string, password: string): Promise<void> {
    const user = await prisma.user.findUnique({ where: { email: email.toLowerCase().trim() } });
    // Same message for unknown email and wrong password, so the page can't be used to find accounts
    if (!user || user.status === 'DELETED' || !(await bcrypt.compare(password, user.passwordHash))) {
      throw new BadRequestError('Email or password is incorrect');
    }
    await this.deleteAccount(user.id, password);
  }
}

export const accountService = new AccountService();
