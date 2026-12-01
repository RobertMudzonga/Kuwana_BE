import request from 'supertest';
import { createApp } from '../src/app';
import prisma from '../src/lib/prisma';
import { generateAccessToken } from '../src/middleware/auth.middleware';
import { buyBoxService } from '../src/modules/catalog/buybox.service';

/**
 * Seller and provider workspaces: home summary, branch scoping for staff, one-tap stock and
 * open/close, Buy Box advice, the owner-only ledger, and provider earnings net of commission.
 */
const app = createApp();
const api = '/api/v1';
const stamp = Date.now();
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const ALL_DAY = { mon: [['00:00', '23:59']], tue: [['00:00', '23:59']], wed: [['00:00', '23:59']], thu: [['00:00', '23:59']], fri: [['00:00', '23:59']], sat: [['00:00', '23:59']], sun: [['00:00', '23:59']] };

const users: string[] = [];
let cityId: string;
let categoryId: string;
let productId: string;
type Store = { token: string; sellerId: string; branchId: string; offerId: string };
let mine: Store;
let rival: Store;
let secondBranchId: string;
let staffToken: string;
let providerToken: string;
let providerId: string;

async function user(key: string, role: 'SELLER' | 'STORE_STAFF' | 'PROVIDER' | 'USER', extra: Record<string, unknown> = {}) {
  const u = await prisma.user.create({ data: { email: `ws_${key}_${stamp}@kuwana.test`, passwordHash: 'x', role, profile: { create: { fullName: `Ws ${key}` } }, ...extra } });
  users.push(u.id);
  return { id: u.id, token: generateAccessToken({ sub: u.id, role, email: u.email }) };
}

async function store(key: string, price: number): Promise<Store> {
  const u = await user(key, 'SELLER');
  const seller = await prisma.sellerProfile.create({ data: { userId: u.id, businessName: `Ws Store ${key} ${stamp}`, slug: `ws-store-${key}-${stamp}`, kycStatus: 'APPROVED' } });
  const branch = await prisma.storeBranch.create({ data: { sellerId: seller.id, code: `WS${key}-${stamp}`, name: `Branch ${key}`, cityId, address: 'x', lat: -17.8, lng: 31.04, operatingHours: ALL_DAY } });
  const offer = await prisma.offer.create({ data: { productId, sellerId: seller.id, storeBranchId: branch.id, priceUsd: price, stockQty: 5, fulfilmentType: 'SELLER_FULFILLED' } });
  return { token: u.token, sellerId: seller.id, branchId: branch.id, offerId: offer.id };
}

beforeAll(async () => {
  cityId = (await prisma.city.create({ data: { name: `Ws City ${stamp}`, slug: `ws-city-${stamp}`, province: 'Test', zone: 'METRO', lat: -17.8, lng: 31.04 } })).id;
  categoryId = (await prisma.category.create({ data: { name: 'Ws Cat', slug: `ws-cat-${stamp}`, commissionRate: 10 } })).id;
  productId = (await prisma.product.create({ data: { sku: `WS${stamp}-K`, slug: `ws${stamp}-k`, title: 'Ws Kettle', categoryId } })).id;
  mine = await store('mine', 12);
  rival = await store('rival', 10);
  secondBranchId = (await prisma.storeBranch.create({ data: { sellerId: mine.sellerId, code: `WS2-${stamp}`, name: 'Branch two', cityId, address: 'y', lat: -17.81, lng: 31.05, operatingHours: ALL_DAY } })).id;
  await buyBoxService.recomputeProduct(productId);
  staffToken = (await user('staff', 'STORE_STAFF', { storeBranchId: mine.branchId })).token;

  const p = await user('provider', 'PROVIDER', { phone: `+26377${String(stamp).slice(-7)}` });
  providerToken = p.token;
  providerId = (await prisma.provider.create({ data: { userId: p.id, businessName: `Ws Kitchen ${stamp}`, category: 'FOOD', phone: '+263770000000', approvalStatus: 'APPROVED' } })).id;
});

afterAll(async () => {
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('kuwana.ledger_maintenance', 'on', true)`; // audit log is append-only
    await tx.auditLog.deleteMany({ where: { actorId: { in: users } } });
  });
  await prisma.order.deleteMany({ where: { providerId } });
  await prisma.provider.deleteMany({ where: { id: providerId } });
  await prisma.offer.deleteMany({ where: { productId } });
  await prisma.product.deleteMany({ where: { id: productId } });
  await prisma.user.updateMany({ where: { id: { in: users } }, data: { storeBranchId: null } });
  await prisma.sellerProfile.deleteMany({ where: { id: { in: [mine.sellerId, rival.sellerId] } } });
  await prisma.category.deleteMany({ where: { id: categoryId } });
  await prisma.city.deleteMany({ where: { id: cityId } });
  await prisma.user.deleteMany({ where: { id: { in: users } } });
  await prisma.$disconnect();
});

describe('Seller workspace', () => {
  it('shows the home summary with the go-live steps and branches', async () => {
    const res = await request(app).get(`${api}/workspace/seller/summary`).set(auth(mine.token));
    expect(res.status).toBe(200);
    expect(res.body.data.store.isOwner).toBe(true);
    expect(res.body.data.branches).toHaveLength(2);
    expect(res.body.data.kycSteps.find((s: { key: string }) => s.key === 'approved').done).toBe(true);
    expect(res.body.data.stock).toMatchObject({ listed: 1, active: 1, losing: 1 });
    expect(res.body.data.balances).not.toBeNull();
  });

  it('explains how to win the Buy Box', async () => {
    const res = await request(app).get(`${api}/workspace/seller/catalog`).set(auth(mine.token));
    const item = res.body.data.items[0];
    expect(item.buyBox).toMatchObject({ winning: false, cheapestOtherUsd: 10, rank: 2 });
    expect(item.buyBox.advice).toMatch(/\$2\.00 cheaper/);
  });

  it('updates stock in one tap and the Buy Box follows', async () => {
    await request(app).post(`${api}/workspace/seller/offers/${rival.offerId}/stock`).set(auth(rival.token)).send({ stockQty: 0 }).expect(200);
    const mineNow = await prisma.offer.findUniqueOrThrow({ where: { id: mine.offerId } });
    expect(mineNow.isBuyBoxWinner).toBe(true);
    const plus = await request(app).post(`${api}/workspace/seller/offers/${mine.offerId}/stock`).set(auth(mine.token)).send({ delta: 3 });
    expect(plus.body.data.stockQty).toBe(8);
    const minus = await request(app).post(`${api}/workspace/seller/offers/${mine.offerId}/stock`).set(auth(mine.token)).send({ delta: -20 });
    expect(minus.body.data.stockQty).toBe(0); // never below zero
    // Another store's offer is off limits
    expect((await request(app).post(`${api}/workspace/seller/offers/${rival.offerId}/stock`).set(auth(mine.token)).send({ stockQty: 9 })).status).toBe(404);
  });

  it('lets staff work only their own branch, and keeps the ledger for the owner', async () => {
    const sum = await request(app).get(`${api}/workspace/seller/summary`).set(auth(staffToken));
    expect(sum.body.data.branches.map((b: { id: string }) => b.id)).toEqual([mine.branchId]);
    expect(sum.body.data.balances).toBeNull();
    expect((await request(app).post(`${api}/workspace/seller/branches/${mine.branchId}/open`).set(auth(staffToken)).send({ isPaused: true })).body.data.openNow).toBe(false);
    expect((await request(app).post(`${api}/workspace/seller/branches/${mine.branchId}/open`).set(auth(staffToken)).send({ isPaused: false })).body.data.openNow).toBe(true);
    expect((await request(app).post(`${api}/workspace/seller/branches/${secondBranchId}/open`).set(auth(staffToken)).send({ isPaused: true })).status).toBe(403);
    expect((await request(app).get(`${api}/workspace/seller/ledger`).set(auth(staffToken))).status).toBe(403);
    expect((await request(app).get(`${api}/workspace/seller/summary?branchId=${secondBranchId}`).set(auth(staffToken))).status).toBe(403);
  });

  it('finds products and filters the ledger', async () => {
    const s = await request(app).get(`${api}/workspace/seller/search?q=Ws Kettle`).set(auth(mine.token));
    expect(s.body.data.results[0]).toMatchObject({ type: 'product', id: mine.offerId });
    const l = await request(app).get(`${api}/workspace/seller/ledger?type=SALES&currency=USD`).set(auth(mine.token));
    expect(l.status).toBe(200);
    expect(l.body.data.totals.entries).toBe(0);
    const bad = await request(app).get(`${api}/workspace/seller/ledger?from=2026-12-02&to=2026-11-01`).set(auth(mine.token));
    expect(bad.status).toBe(400);
  });
});

describe('Provider workspace', () => {
  it('lists the go-live steps still to do', async () => {
    const res = await request(app).get(`${api}/workspace/provider/summary`).set(auth(providerToken));
    expect(res.status).toBe(200);
    const todo = res.body.data.steps.filter((s: { done: boolean }) => !s.done).map((s: { key: string }) => s.key);
    expect(todo).toEqual(expect.arrayContaining(['location', 'hours', 'services']));
    expect(res.body.data.discoverable).toBe(false);
  });

  it('reports earnings net of Kuwana’s commission, with a CSV', async () => {
    const buyer = await user('buyer', 'USER');
    const base = { userId: buyer.id, providerId, subtotal: 20, totalAmount: 22, deliveryFee: 2, commission: 2, address: {} };
    await prisma.order.create({ data: { ...base, reference: `WS${stamp}A`, checkoutRef: `ws-${stamp}-a`, status: 'DELIVERED', paymentStatus: 'PAID' } });
    await prisma.order.create({ data: { ...base, reference: `WS${stamp}B`, checkoutRef: `ws-${stamp}-b`, status: 'CANCELLED', paymentStatus: 'REFUNDED' } });
    const res = await request(app).get(`${api}/workspace/provider/earnings`).set(auth(providerToken));
    expect(res.body.data.totals).toMatchObject({ orders: 1, salesUsd: 20, commissionUsd: 2, netUsd: 18 });
    expect(res.body.data.items).toHaveLength(2);
    const csv = await request(app).get(`${api}/workspace/provider/earnings?format=csv`).set(auth(providerToken));
    expect(csv.headers['content-type']).toMatch(/text\/csv/);
    expect(csv.text).toMatch(/TOTAL.*18\.00/);
    await prisma.order.deleteMany({ where: { providerId } });
  });

  it('is for providers only', async () => {
    expect((await request(app).get(`${api}/workspace/provider/summary`).set(auth(mine.token))).status).toBe(403);
  });
});
