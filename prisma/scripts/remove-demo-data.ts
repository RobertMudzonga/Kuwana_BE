/**
 * Remove demo and test data so the platform starts clean for real sellers and buyers.
 *
 *   npx tsx prisma/scripts/remove-demo-data.ts          # dry run: shows what would go
 *   npx tsx prisma/scripts/remove-demo-data.ts --yes    # does it (one transaction; all or nothing)
 *
 * Deletes: demo/test accounts (seeded @example.zw / @example.com, paytest*, e2e_*, @kuwana.test) and
 * everything they own (stores, branches, providers, menu items, drivers, addresses, wallets);
 * every product and offer; every order, parcel, delivery job, payment, ledger entry, payout,
 * withdrawal, return, review, notification and alert.
 *
 * Keeps: real accounts (anything not matching the demo patterns, incl. admins and anonymised
 * deleted accounts), categories, brands, towns/suburbs/zones and prices, pickup points, hubs,
 * emergency numbers, market & platform settings, exchange rates, and the audit log (append-only
 * by design; entries by removed accounts lose their actor link).
 *
 * Back up first: docker exec sosa_postgres sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' > backup.dump
 */
import { Prisma } from '@prisma/client';
import prisma from '../../src/lib/prisma';

const execute = process.argv.includes('--yes');

const DEMO_USERS: Prisma.UserWhereInput = {
  OR: [
    { email: { endsWith: '@example.zw' } },
    { email: { endsWith: '@example.com' } },
    { email: { endsWith: '@kuwana.test' } },
    { email: { startsWith: 'paytest' } },
    { email: { startsWith: 'e2e_' } },
  ],
};

/** Activity tables: emptied completely (all of it was produced by demo and test runs) */
const ACTIVITY_TABLES = [
  'ledger_entries', 'driver_wallet_entries', 'driver_withdrawals', 'wallet_withdrawals', 'payouts', 'cod_remittances',
  'return_items', 'return_requests', 'market_reviews', 'product_reviews', 'reviews', 'store_order_events',
  'delivery_jobs', 'market_order_items', 'shipments', 'market_orders', 'inbound_shipment_items', 'inbound_shipments',
  'product_requests', 'order_status_history', 'order_items', 'deliveries', 'orders', 'payments',
  'notifications', 'ops_alerts', 'emergency_alerts', 'product_favourites', 'favourites', 'phone_verifications', 'password_reset_tokens',
];

async function main() {
  const [demoUsers, keptUsers] = await Promise.all([
    prisma.user.findMany({ where: DEMO_USERS, select: { email: true, role: true } }),
    prisma.user.findMany({ where: { NOT: DEMO_USERS }, select: { email: true, role: true } }),
  ]);
  const counts = await prisma.$queryRawUnsafe<{ table: string; rows: number }[]>(
    ACTIVITY_TABLES.map((t) => `SELECT '${t}' AS table, COUNT(*)::int AS rows FROM "${t}"`).join(' UNION ALL '),
  );
  console.log(`Demo/test accounts to delete: ${demoUsers.length}`);
  for (const r of Object.entries(demoUsers.reduce<Record<string, number>>((a, u) => ({ ...a, [u.role]: (a[u.role] ?? 0) + 1 }), {}))) console.log(`  ${r[0]}: ${r[1]}`);
  console.log(`Accounts kept: ${keptUsers.map((u) => `${u.email} (${u.role})`).join(', ')}`);
  console.log(`Products to delete: ${await prisma.product.count()} (with ${await prisma.offer.count()} offers)`);
  console.log('Activity to clear:', counts.filter((c) => c.rows > 0).map((c) => `${c.table} ${c.rows}`).join(', ') || 'none');

  if (!execute) {
    console.log('\nDry run. Nothing changed. Re-run with --yes to delete.');
    return;
  }

  await prisma.$transaction(async (tx) => {
    // Ledger, driver wallet entries and the audit log are append-only; this switch allows maintenance in this transaction only
    await tx.$executeRaw`SELECT set_config('kuwana.ledger_maintenance', 'on', true)`;
    await tx.$executeRawUnsafe(`TRUNCATE ${ACTIVITY_TABLES.map((t) => `"${t}"`).join(', ')}`);

    // Catalog: every product (images and offers go with them); keep categories and brands
    await tx.product.deleteMany({});
    await tx.storeBranch.deleteMany({ where: { seller: { user: { NOT: DEMO_USERS } } } });

    // Demo accounts and everything they own (profiles, stores, providers, drivers, addresses, wallets, devices, sessions)
    await tx.user.updateMany({ where: DEMO_USERS, data: { storeBranchId: null, hubId: null, pickupPointId: null } });
    await tx.user.deleteMany({ where: DEMO_USERS });

    // Kept accounts start from zero: no store credit (its ledger is gone) and no made-up ratings
    await tx.wallet.updateMany({ data: { balanceUsd: 0 } });
    await tx.sellerProfile.updateMany({ data: { ratingAvg: 0, ratingCount: 0, slaScore: 100, disputeRate: 0, payoutHoldAt: null, payoutHoldReason: null } });
    await tx.provider.updateMany({ data: { rating: 0, reviewCount: 0 } });
    await tx.promoCode.updateMany({ data: { usedCount: 0 } });
  }, { timeout: 120_000 });

  const after = {
    users: await prisma.user.count(), sellers: await prisma.sellerProfile.count(), providers: await prisma.provider.count(),
    products: await prisma.product.count(), offers: await prisma.offer.count(), marketOrders: await prisma.marketOrder.count(),
    orders: await prisma.order.count(), categories: await prisma.category.count(), cities: await prisma.city.count(),
    suburbs: await prisma.suburb.count(), pickupPoints: await prisma.pickupPoint.count(), emergencyContacts: await prisma.emergencyContact.count(),
  };
  console.log('\nDone. Now:', after);
}

main()
  .catch((e) => { console.error('Nothing was changed:', e.message); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
