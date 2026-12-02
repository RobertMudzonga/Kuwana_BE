/**
 * A throwaway driver sandbox for trying the driver app on a clean database.
 *
 *   npx tsx prisma/scripts/driver-sandbox.ts up     # creates a test store, buyer and approved driver, and 3 jobs waiting for a driver
 *   npx tsx prisma/scripts/driver-sandbox.ts jobs   # adds 3 more jobs (after you've delivered some)
 *   npx tsx prisma/scripts/driver-sandbox.ts down   # removes everything it created (only sandbox.*@kuwana.test records)
 *
 * Sign in as sandbox.driver@kuwana.test / Sandbox@1234! . Every sandbox order's customer PIN is 123456;
 * the 4-digit pickup PIN is printed for each job (and shown in the store portal for sandbox.store@kuwana.test).
 */
import bcrypt from 'bcryptjs';
import prisma from '../../src/lib/prisma';
import { hashSecret } from '../../src/lib/secrets';
import { buyBoxService } from '../../src/modules/catalog/buybox.service';
import { marketCheckoutService } from '../../src/modules/market/checkout.service';
import { storeOrdersService, pickupPinFor } from '../../src/modules/store/store-orders.service';
import { storeContext } from '../../src/modules/store/store.context';
import { moveWallet } from '../../src/modules/drivers/driver-wallet';

const EMAIL = (k: string) => `sandbox.${k}@kuwana.test`;
const PASSWORD = 'Sandbox@1234!';
const CUSTOMER_PIN = '123456';
const ALL_DAY = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, [['00:00', '23:59']]]));
const HARARE = { lat: -17.8292, lng: 31.0522 };

async function up() {
  if (await prisma.user.findUnique({ where: { email: EMAIL('driver') } })) {
    console.log('Sandbox already exists. Run "down" first, or "jobs" to add more jobs.');
    return;
  }
  const city = await prisma.city.findFirstOrThrow({ where: { slug: 'harare' } });
  const category = await prisma.category.findFirstOrThrow({ where: { parentId: null }, orderBy: { sortOrder: 'asc' } });
  const hash = await bcrypt.hash(PASSWORD, 12);

  const owner = await prisma.user.create({ data: { email: EMAIL('store'), passwordHash: hash, role: 'SELLER', emailVerified: true, phone: '+263770000901', phoneVerified: true, profile: { create: { fullName: 'Sandbox Store' } } } });
  const seller = await prisma.sellerProfile.create({ data: { userId: owner.id, businessName: 'Sandbox Store', slug: 'sandbox-store', kycStatus: 'APPROVED', phone: '+263770000901' } });
  const branch = await prisma.storeBranch.create({
    data: { sellerId: seller.id, code: 'SANDBOX-1', name: 'Avondale', cityId: city.id, address: '1 Sandbox Rd, Avondale', landmark: 'Next to the test signboard', lat: -17.8005, lng: 31.0436, operatingHours: ALL_DAY, phone: '+263770000901', locationVerifiedAt: new Date() },
  });
  for (const [sku, title, price] of [['SANDBOX-KETTLE', 'Sandbox Kettle', 12], ['SANDBOX-TV', 'Sandbox TV (high value)', 180]] as const) {
    const product = await prisma.product.create({ data: { sku, slug: sku.toLowerCase(), title, categoryId: category.id } });
    await prisma.offer.create({ data: { productId: product.id, sellerId: seller.id, storeBranchId: branch.id, priceUsd: price, stockQty: 100, fulfilmentType: 'SELLER_FULFILLED' } });
    await buyBoxService.recomputeProduct(product.id);
  }

  const buyer = await prisma.user.create({ data: { email: EMAIL('buyer'), passwordHash: hash, phone: '+263770000902', phoneVerified: true, codTrustScore: 80, emailVerified: true, profile: { create: { fullName: 'Sandbox Buyer' } } } });
  await prisma.address.create({ data: { userId: buyer.id, label: 'Home', line1: '22 Test Lane', suburb: 'Mount Pleasant', city: city.name, cityId: city.id, landmark: 'Blue gate', lat: -17.7744, lng: 31.0469, isDefault: true } });

  const driverUser = await prisma.user.create({ data: { email: EMAIL('driver'), passwordHash: hash, role: 'DRIVER', phone: '+263770000903', phoneVerified: true, emailVerified: true, profile: { create: { fullName: 'Sandbox Driver' } } } });
  const driver = await prisma.driverProfile.create({
    data: {
      userId: driverUser.id, nationalId: '00-000000-X-00', licenseNumber: 'SANDBOX1', licenseExpiry: new Date(Date.now() + 365 * 86_400_000), vehicleClass: 'BIKE', vehicleReg: 'SBX 001',
      kycStatus: 'APPROVED', approvedAt: new Date(), cityId: city.id, isOnline: false, lat: HARARE.lat, lng: HARARE.lng, locationUpdatedAt: new Date(), wallet: { create: {} },
    },
  });
  await prisma.$transaction((tx) => moveWallet(tx, driver.id, 'ADJUSTMENT', { available: 100 }, { memo: 'Sandbox float' }));
  await jobs();
  console.log(`\nSign in as ${EMAIL('driver')} / ${PASSWORD} (go online to see the jobs). Store: ${EMAIL('store')} / ${PASSWORD}.`);
}

/** Places paid orders as the sandbox buyer and has the store mark them ready, so they're offered to drivers */
async function jobs() {
  const buyer = await prisma.user.findUniqueOrThrow({ where: { email: EMAIL('buyer') }, include: { addresses: true } });
  const owner = await prisma.user.findUniqueOrThrow({ where: { email: EMAIL('store') } });
  const offers = await prisma.offer.findMany({ where: { seller: { userId: owner.id } }, include: { product: true }, orderBy: { priceUsd: 'asc' } });
  const ctx = await storeContext({ sub: owner.id, role: 'SELLER', email: owner.email });
  const plan = [{ offer: offers[0], qty: 1 }, { offer: offers[0], qty: 3 }, { offer: offers[1], qty: 1 }]; // the TV needs more float than the driver has
  for (const p of plan) {
    const dto = { items: [{ offerId: p.offer.id, quantity: p.qty }], fulfilment: { mode: 'DELIVERY' as const, addressId: buyer.addresses[0].id }, paymentCurrency: 'USD' as const, paymentMethod: 'CARD' as const };
    const quote = await marketCheckoutService.quote(buyer.id, dto as never);
    const placed = await marketCheckoutService.placeOrder(buyer.id, { ...dto, expectedTotalUsd: (quote as { totals: { total: { usd: number } } }).totals.total.usd } as never) as { order: { id: string }; payment: { id: string } | null };
    if (placed.payment) await marketCheckoutService.onPaymentSucceeded(placed.payment.id);
    const order = await prisma.marketOrder.findUniqueOrThrow({ where: { id: placed.order.id }, include: { shipments: true } });
    await prisma.marketOrder.update({ where: { id: order.id }, data: { collectionPinHash: hashSecret(`pin:${order.reference}`, CUSTOMER_PIN) } });
    for (const s of order.shipments) {
      await prisma.deliveryJob.updateMany({ where: { shipmentId: s.id }, data: { deliveryOtpHash: hashSecret(`pin:${order.reference}`, CUSTOMER_PIN) } });
      await storeOrdersService.accept(ctx, s.id);
      await storeOrdersService.ready(ctx, s.id);
      const job = await prisma.deliveryJob.findUniqueOrThrow({ where: { shipmentId: s.id } });
      console.log(`Job ${job.reference}: ${p.qty} × ${p.offer.product.title}, pickup PIN ${pickupPinFor(job.id)}, customer PIN ${CUSTOMER_PIN}`);
    }
  }
}

async function down() {
  const users = await prisma.user.findMany({ where: { email: { startsWith: 'sandbox.', endsWith: '@kuwana.test' } }, select: { id: true } });
  const ids = users.map((u) => u.id);
  if (!ids.length) { console.log('No sandbox to remove.'); return; }
  const orders = (await prisma.marketOrder.findMany({ where: { userId: { in: ids } }, select: { id: true } })).map((o) => o.id);
  const sellers = (await prisma.sellerProfile.findMany({ where: { userId: { in: ids } }, select: { id: true } })).map((s) => s.id);
  const drivers = (await prisma.driverProfile.findMany({ where: { userId: { in: ids } }, select: { id: true } })).map((d) => d.id);
  await prisma.$transaction(async (tx) => {
    // Ledgers and the audit log are append-only; maintenance mode lets us remove only the sandbox's rows
    await tx.$executeRaw`SELECT set_config('kuwana.ledger_maintenance', 'on', true)`;
    await tx.ledgerEntry.deleteMany({ where: { OR: [{ orderId: { in: orders } }, { userId: { in: ids } }, { sellerId: { in: sellers } }] } });
    await tx.driverWalletEntry.deleteMany({ where: { driverId: { in: drivers } } });
    await tx.driverWithdrawal.deleteMany({ where: { driverId: { in: drivers } } });
    await tx.codRemittance.deleteMany({ where: { orderId: { in: orders } } });
    await tx.marketReview.deleteMany({ where: { orderId: { in: orders } } });
    await tx.returnRequest.deleteMany({ where: { orderId: { in: orders } } });
    await tx.payment.deleteMany({ where: { OR: [{ checkoutRef: { in: orders } }, { checkoutRef: { in: drivers } }] } });
    await tx.notification.deleteMany({ where: { userId: { in: ids } } });
    await tx.marketOrder.deleteMany({ where: { id: { in: orders } } });
    await tx.product.deleteMany({ where: { sku: { startsWith: 'SANDBOX-' } } });
    await tx.auditLog.deleteMany({ where: { actorId: { in: ids } } });
    await tx.user.deleteMany({ where: { id: { in: ids } } });
  });
  console.log(`Removed the sandbox (${ids.length} accounts, ${orders.length} orders).`);
}

const cmd = process.argv[2];
(cmd === 'up' ? up() : cmd === 'jobs' ? jobs() : cmd === 'down' ? down() : Promise.resolve(console.log('Use: up | jobs | down')))
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
