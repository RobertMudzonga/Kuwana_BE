import request from 'supertest';
import { createApp } from '../src/app';
import prisma from '../src/lib/prisma';
import { generateAccessToken } from '../src/middleware/auth.middleware';
import { setPayoutProvider } from '../src/modules/disbursements/disbursements.service';
import { buyBoxService } from '../src/modules/catalog/buybox.service';

/**
 * Buyer extras: editing addresses, saving catalog products, wallet withdrawals through the payout queue,
 * public store pages and the admin review list.
 */
const app = createApp();
const api = '/api/v1';
const stamp = Date.now();
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const created: string[] = [];

async function person(label: string, role: 'USER' | 'ADMIN' | 'SELLER', extra: Record<string, unknown> = {}) {
  const email = `extras_${label}_${stamp}@kuwana.test`;
  const u = await prisma.user.create({ data: { email, passwordHash: 'x', role, profile: { create: { fullName: `Extras ${label}` } }, ...extra } });
  created.push(u.id);
  return { id: u.id, token: generateAccessToken({ sub: u.id, role, email }) };
}

let buyer: { id: string; token: string };
let admin: { id: string; token: string };
const phone = `+26377${String(stamp).slice(-7)}`;

/** Our own store, product and parcel, so the tests don't depend on demo data */
const fx = { cityId: '', categoryId: '', productId: '', productSlug: '', sellerId: '', sellerSlug: '', offerId: '', orderId: '', shipmentId: '' };
const ALL_DAY = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, [['00:00', '23:59']]]));

beforeAll(async () => {
  buyer = await person('buyer', 'USER');
  admin = await person('admin', 'ADMIN');
  const owner = await person('owner', 'SELLER');
  fx.cityId = (await prisma.city.create({ data: { name: `Ex City ${stamp}`, slug: `ex-city-${stamp}`, province: 'Test', zone: 'METRO', lat: -17.8, lng: 31.04 } })).id;
  fx.categoryId = (await prisma.category.create({ data: { name: 'Ex Cat', slug: `ex-cat-${stamp}`, commissionRate: 10 } })).id;
  const product = await prisma.product.create({ data: { sku: `EX${stamp}`, slug: `ex-kettle-${stamp}`, title: 'Ex Kettle', categoryId: fx.categoryId } });
  [fx.productId, fx.productSlug] = [product.id, product.slug];
  const seller = await prisma.sellerProfile.create({ data: { userId: owner.id, businessName: `Ex Store ${stamp}`, slug: `ex-store-${stamp}`, kycStatus: 'APPROVED' } });
  [fx.sellerId, fx.sellerSlug] = [seller.id, seller.slug];
  const branch = await prisma.storeBranch.create({ data: { sellerId: seller.id, code: `EX-${stamp}`, name: 'Ex Branch', cityId: fx.cityId, address: 'x', lat: -17.8, lng: 31.04, operatingHours: ALL_DAY } });
  fx.offerId = (await prisma.offer.create({ data: { productId: product.id, sellerId: seller.id, storeBranchId: branch.id, priceUsd: 25, stockQty: 4, fulfilmentType: 'SELLER_FULFILLED' } })).id;
  await buyBoxService.recomputeProduct(product.id);
  const order = await prisma.marketOrder.create({
    data: {
      reference: `EX${stamp}`, userId: buyer.id, status: 'COMPLETED', paymentStatus: 'PAID', paymentMethod: 'CARD', paymentCurrency: 'USD', lockedExchangeRate: 1,
      deliveryMode: 'DELIVERY', deliveryAddress: {}, destinationCityId: fx.cityId, recipientName: 'Ex Buyer', recipientPhone: phone,
      itemsSubtotalUsd: 25, totalUsd: 25, totalZwg: 0, amountDue: 25,
    },
  });
  fx.orderId = order.id;
  fx.shipmentId = (await prisma.shipment.create({ data: { orderId: order.id, reference: `EX${stamp}-1`, sequence: 1, sourceType: 'SELLER_FULFILLED', tier: 'STORE_DELIVERY', status: 'DELIVERED', etaMinDays: 0, etaMaxDays: 0, sellerId: seller.id, storeBranchId: branch.id } })).id;
});

afterAll(async () => {
  setPayoutProvider(null);
  await prisma.productFavourite.deleteMany({ where: { userId: { in: created } } });
  await prisma.walletWithdrawal.deleteMany({ where: { userId: { in: created } } });
  await prisma.marketReview.deleteMany({ where: { userId: { in: created } } });
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('kuwana.ledger_maintenance', 'on', true)`;
    await tx.ledgerEntry.deleteMany({ where: { userId: { in: created } } });
  });
  await prisma.marketOrder.deleteMany({ where: { id: fx.orderId } });
  await prisma.product.deleteMany({ where: { id: fx.productId } });
  await prisma.sellerProfile.deleteMany({ where: { id: fx.sellerId } });
  await prisma.category.deleteMany({ where: { id: fx.categoryId } });
  await prisma.city.deleteMany({ where: { id: fx.cityId } });
  await prisma.user.deleteMany({ where: { id: { in: created } } });
  await prisma.$disconnect();
});

describe('Saved addresses', () => {
  it('can be edited, and the default moves with it', async () => {
    const home = await request(app).post(`${api}/addresses`).set(auth(buyer.token)).send({ label: 'Home', line1: '12 Jacaranda Rd', city: 'Harare' });
    const work = await request(app).post(`${api}/addresses`).set(auth(buyer.token)).send({ label: 'Work', line1: '5 Samora Machel', city: 'Harare' });
    expect(home.body.data.isDefault).toBe(true);

    const edit = await request(app).patch(`${api}/addresses/${work.body.data.id}`).set(auth(buyer.token))
      .send({ line1: '7 Samora Machel Ave', landmark: 'Next to the bank', lat: -17.83, lng: 31.05, isDefault: true });
    expect(edit.status).toBe(200);
    expect(edit.body.data).toMatchObject({ line1: '7 Samora Machel Ave', landmark: 'Next to the bank', isDefault: true });
    expect((await prisma.address.findUniqueOrThrow({ where: { id: home.body.data.id } })).isDefault).toBe(false);

    // Pins need both coordinates; optional fields can be cleared
    expect((await request(app).patch(`${api}/addresses/${work.body.data.id}`).set(auth(buyer.token)).send({ lat: -17.8 })).status).toBe(422);
    const cleared = await request(app).patch(`${api}/addresses/${work.body.data.id}`).set(auth(buyer.token)).send({ landmark: null });
    expect(cleared.body.data.landmark).toBeNull();

    // Nobody else's address
    expect((await request(app).patch(`${api}/addresses/${work.body.data.id}`).set(auth(admin.token)).send({ label: 'Mine' })).status).toBe(404);
  });
});

describe('Saved products', () => {
  it('saves, lists and removes catalog products', async () => {
    const product = await prisma.product.findUniqueOrThrow({ where: { id: fx.productId } });
    expect((await request(app).post(`${api}/favourites/products`).set(auth(buyer.token)).send({ productId: product.id })).status).toBe(201);
    // Saving twice is fine
    expect((await request(app).post(`${api}/favourites/products`).set(auth(buyer.token)).send({ productId: product.id })).status).toBe(201);

    expect((await request(app).get(`${api}/favourites/products/ids`).set(auth(buyer.token))).body.data).toEqual([product.id]);
    const list = await request(app).get(`${api}/favourites/products`).set(auth(buyer.token));
    expect(list.body.data[0]).toMatchObject({ id: product.id, slug: product.slug, inStock: true });

    await request(app).delete(`${api}/favourites/products/${product.id}`).set(auth(buyer.token));
    expect((await request(app).get(`${api}/favourites/products/ids`).set(auth(buyer.token))).body.data).toEqual([]);
  });
});

describe('Wallet withdrawals and the payout queue', () => {
  const balance = async () => (await request(app).get(`${api}/wallet`).set(auth(buyer.token))).body.data.balance.usd;

  it('needs a verified phone and enough balance; the money leaves the wallet on request', async () => {
    await request(app).post(`${api}/wallet/credit`).set(auth(admin.token)).send({ userId: buyer.id, amountUsd: 10, memo: 'Refund' });
    const body = { amountUsd: 4, method: 'ECOCASH', phone };
    expect((await request(app).post(`${api}/wallet/withdrawals`).set(auth(buyer.token)).send(body)).body.message).toContain('Verify your phone');

    await prisma.user.update({ where: { id: buyer.id }, data: { phone, phoneVerified: true } });
    expect((await request(app).post(`${api}/wallet/withdrawals`).set(auth(buyer.token)).send({ ...body, amountUsd: 15 })).status).toBe(400);
    expect((await request(app).post(`${api}/wallet/withdrawals`).set(auth(buyer.token)).send({ ...body, amountUsd: 0.5 })).status).toBe(422);

    const ok = await request(app).post(`${api}/wallet/withdrawals`).set(auth(buyer.token)).send(body);
    expect(ok.status).toBe(200);
    expect(ok.body.data).toMatchObject({ status: 'REQUESTED', amountUsd: 4, method: 'ECOCASH' });
    expect(await balance()).toBe(6);
    // One at a time
    expect((await request(app).post(`${api}/wallet/withdrawals`).set(auth(buyer.token)).send(body)).status).toBe(400);
  });

  it('shows in the payout queue and the CSV; rejecting puts the money back', async () => {
    expect((await request(app).get(`${api}/control/disbursements`).set(auth(buyer.token))).status).toBe(403);
    const q = await request(app).get(`${api}/control/disbursements`).set(auth(admin.token));
    expect(q.status).toBe(200);
    expect(q.body.data.provider).toEqual({ name: 'manual', connected: false });
    const row = q.body.data.rows.find((r: { kind: string; destination: string }) => r.kind === 'BUYER' && r.destination === phone);
    expect(row).toMatchObject({ amountUsd: 4, method: 'ECOCASH', canSend: false });

    const csv = await request(app).get(`${api}/control/disbursements.csv`).set(auth(admin.token));
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.text.split('\n')[0]).toBe('Reference,Type,Payee,Method,Destination,Currency,Amount,Amount (USD),Requested');
    expect(csv.text).toContain(`${row.reference},buyer,`);

    // No provider: sending is refused with a clear message
    const send = await request(app).post(`${api}/control/disbursements/${row.id}/send`).set(auth(admin.token)).send({ kind: 'BUYER' });
    expect(send.status).toBe(400);
    expect(send.body.message).toContain('No payout provider');

    const rej = await request(app).post(`${api}/control/disbursements/${row.id}/reject`).set(auth(admin.token)).send({ kind: 'BUYER', note: 'Number not registered' });
    expect(rej.status).toBe(200);
    expect(await balance()).toBe(10);
  });

  it('records a manual payment, or sends through a connected provider', async () => {
    const first = await request(app).post(`${api}/wallet/withdrawals`).set(auth(buyer.token)).send({ amountUsd: 3, method: 'ECOCASH', phone });
    const paid = await request(app).post(`${api}/control/disbursements/${first.body.data.id}/paid`).set(auth(admin.token)).send({ kind: 'BUYER', externalRef: 'MP241201.1234' });
    expect(paid.body.data).toMatchObject({ status: 'PAID', externalRef: 'MP241201.1234' });
    expect(await balance()).toBe(7);

    setPayoutProvider({ name: 'test-ecocash', supports: (m) => m === 'ECOCASH', send: async (r) => ({ status: 'PAID', externalRef: `TX-${r.reference}` }) });
    const second = await request(app).post(`${api}/wallet/withdrawals`).set(auth(buyer.token)).send({ amountUsd: 2, method: 'ECOCASH', phone });
    const q = await request(app).get(`${api}/control/disbursements`).set(auth(admin.token));
    expect(q.body.data.rows.find((r: { id: string }) => r.id === second.body.data.id).canSend).toBe(true);
    const sent = await request(app).post(`${api}/control/disbursements/${second.body.data.id}/send`).set(auth(admin.token)).send({ kind: 'BUYER' });
    expect(sent.status).toBe(200);
    expect(sent.body.data).toMatchObject({ status: 'PAID', payout: { status: 'PAID', externalRef: `TX-${second.body.data.reference}` } });
    setPayoutProvider(null);

    const mine = await request(app).get(`${api}/wallet/withdrawals`).set(auth(buyer.token));
    expect(mine.body.data.map((w: { status: string }) => w.status)).toEqual(['PAID', 'PAID', 'REJECTED']);
  });
});

describe('Store pages and review moderation', () => {
  it('shows a store with its branches, products at its own prices and reviews', async () => {
    const seller = await prisma.sellerProfile.findUniqueOrThrow({ where: { id: fx.sellerId } });
    const page = await request(app).get(`${api}/sellers/${seller.slug}`);
    expect(page.status).toBe(200);
    expect(Array.isArray(page.body.data.branches)).toBe(true);
    expect(Array.isArray(page.body.data.reviews)).toBe(true);

    const products = await request(app).get(`${api}/sellers/${seller.slug}/products`);
    expect(products.status).toBe(200);
    expect(products.body.data.total).toBeGreaterThan(0);
    const first = products.body.data.items[0];
    const offer = await prisma.offer.findUniqueOrThrow({ where: { id: first.offerId } });
    expect([offer.sellerId, first.priceUsd]).toEqual([seller.id, offer.priceUsd.toNumber()]);

    expect((await request(app).get(`${api}/sellers/no-such-store-${stamp}`)).status).toBe(404);
  });

  it('admins browse store reviews and hide one; the store’s rating follows', async () => {
    const seller = await prisma.sellerProfile.findUniqueOrThrow({ where: { id: fx.sellerId } });
    // A 1-star review written straight to the table for our delivered parcel
    const shipment = await prisma.shipment.findUniqueOrThrow({ where: { id: fx.shipmentId } });
    const review = await prisma.marketReview.create({
      data: { shipmentId: shipment.id, orderId: shipment.orderId, userId: buyer.id, sellerId: seller.id, storeRating: 1, comment: `Rude staff ${stamp}` },
    });

    expect((await request(app).get(`${api}/catalog/admin/reviews?type=store`).set(auth(buyer.token))).status).toBe(403);
    const low = await request(app).get(`${api}/catalog/admin/reviews?type=store&filter=low`).set(auth(admin.token));
    expect(low.status).toBe(200);
    expect(low.body.data.items.map((i: { id: string }) => i.id)).toContain(review.id);

    const hide = await request(app).patch(`${api}/catalog/admin/store-reviews/${review.id}`).set(auth(admin.token)).send({ hidden: true });
    expect(hide.status).toBe(200);
    const visible = await prisma.marketReview.aggregate({ where: { sellerId: review.sellerId, isHidden: false }, _count: { _all: true } });
    expect((await prisma.sellerProfile.findUniqueOrThrow({ where: { id: review.sellerId } })).ratingCount).toBe(visible._count._all);

    const hidden = await request(app).get(`${api}/catalog/admin/reviews?type=store&filter=hidden`).set(auth(admin.token));
    expect(hidden.body.data.items.map((i: { id: string }) => i.id)).toContain(review.id);

    const products = await request(app).get(`${api}/catalog/admin/reviews?type=product`).set(auth(admin.token));
    expect(products.status).toBe(200);
    expect(Array.isArray(products.body.data.items)).toBe(true);
  });
});
