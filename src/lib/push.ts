import axios from 'axios';
import prisma from './prisma';
import { env } from '../config/env';
import { logger } from './logger';

export type PushData =
  | { type: 'ORDER_UPDATE'; orderId: string }
  /** Marketplace order update for the buyer (opens the order) */
  | { type: 'MARKET_ORDER'; orderId: string }
  | { type: 'NEW_ORDER'; orderId: string }
  | { type: 'NEW_DELIVERY'; orderId?: string }
  /** Marketplace: a parcel for a store branch to accept (opens the store queue) */
  | { type: 'STORE_ORDER'; orderId: string }
  /** Marketplace: delivery jobs near a gig driver (opens the driver feed) */
  | { type: 'DELIVERY_JOB' }
  /** Admin: a parcel or money check needs attention (opens the watch screen) */
  | { type: 'OPS_ALERT' }
  | { type: 'EMERGENCY_ALERT'; alertId: string }
  | { type: 'PRODUCT_REQUEST'; requestId: string };

interface PushMessage {
  title: string;
  body: string;
  data: PushData;
}

interface PushOptions {
  /** Keep a copy in each user's inbox (default true). Off for short-lived offers such as job broadcasts. */
  inbox?: boolean;
}

/** Inbox entries older than this are deleted by the daily clean-up */
export const INBOX_KEEP_DAYS = 90;

const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';

/**
 * Send a push notification to every device of the given users via the Expo Push API.
 * Fire-and-forget: failures are logged, never thrown, so they can't break the request.
 */
export async function sendPushToUsers(userIds: string[], message: PushMessage, opts: PushOptions = {}): Promise<void> {
  if (!userIds.length) return;
  if (opts.inbox !== false) {
    await prisma.notification
      .createMany({ data: [...new Set(userIds)].map((userId) => ({ userId, title: message.title, body: message.body, data: message.data })) })
      .catch((err) => logger.warn('Could not save notifications to the inbox', { err: (err as Error).message }));
  }
  if (env.NODE_ENV === 'test') return;
  try {
    const devices = await prisma.device.findMany({ where: { userId: { in: userIds } } });
    if (!devices.length) return;

    const payload = devices.map((d) => ({
      to: d.token,
      title: message.title,
      body: message.body,
      data: message.data,
      sound: 'default',
      channelId: 'orders',
    }));

    // Expo accepts up to 100 messages per request
    for (let i = 0; i < payload.length; i += 100) {
      const chunk = payload.slice(i, i + 100);
      const { data } = await axios.post(EXPO_PUSH_URL, chunk, {
        headers: {
          'Content-Type': 'application/json',
          ...(env.EXPO_ACCESS_TOKEN ? { Authorization: `Bearer ${env.EXPO_ACCESS_TOKEN}` } : {}),
        },
        timeout: 10000,
      });
      // Remove tokens Expo says are no longer registered
      const tickets: Array<{ status: string; details?: { error?: string } }> = data?.data ?? [];
      const dead = tickets
        .map((t, idx) => (t.status === 'error' && t.details?.error === 'DeviceNotRegistered' ? chunk[idx].to : null))
        .filter((t): t is string => !!t);
      if (dead.length) await prisma.device.deleteMany({ where: { token: { in: dead } } });
    }
  } catch (err) {
    logger.warn('Push notification failed', { err: (err as Error).message });
  }
}

export async function sendPushToRole(role: 'ADMIN' | 'DRIVER', message: PushMessage, opts: PushOptions = {}): Promise<void> {
  const users = await prisma.user.findMany({ where: { role, status: 'ACTIVE' }, select: { id: true } });
  await sendPushToUsers(users.map((u) => u.id), message, opts);
}

/** Tell a marketplace buyer about their order (push + inbox). Never throws. */
export async function notifyOrderOwner(orderId: string, title: string, body: string): Promise<void> {
  try {
    const order = await prisma.marketOrder.findUnique({ where: { id: orderId }, select: { userId: true } });
    if (order) await sendPushToUsers([order.userId], { title, body, data: { type: 'MARKET_ORDER', orderId } });
  } catch (err) {
    logger.warn('Order notification failed', { orderId, err: (err as Error).message });
  }
}

/** Daily: drop inbox entries older than INBOX_KEEP_DAYS */
export async function pruneInbox(): Promise<number> {
  const { count } = await prisma.notification.deleteMany({ where: { createdAt: { lt: new Date(Date.now() - INBOX_KEEP_DAYS * 86_400_000) } } });
  return count;
}
