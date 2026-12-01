import { PrismaClient } from '@prisma/client';

/**
 * Runs once after the whole suite. Test files delete the users, products and parcels they create; reviews and
 * inbox notifications have no foreign keys to them, so anything left pointing at a deleted row is removed here.
 */
export default async function teardown() {
  const prisma = new PrismaClient();
  try {
    await prisma.$executeRaw`DELETE FROM product_reviews r WHERE NOT EXISTS (SELECT 1 FROM products p WHERE p.id = r.product_id) OR NOT EXISTS (SELECT 1 FROM users u WHERE u.id = r.user_id)`;
    await prisma.$executeRaw`DELETE FROM market_reviews r WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.id = r.user_id) OR NOT EXISTS (SELECT 1 FROM shipments s WHERE s.id = r.shipment_id)`;
    await prisma.$executeRaw`DELETE FROM notifications n WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.id = n.user_id)`;
    await prisma.$executeRaw`DELETE FROM product_favourites f WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.id = f.user_id) OR NOT EXISTS (SELECT 1 FROM products p WHERE p.id = f.product_id)`;
    await prisma.$executeRaw`DELETE FROM ops_alerts a WHERE a.kind = 'DELIVERY' AND NOT EXISTS (SELECT 1 FROM shipments s WHERE s.id = a.subject_id)`;
  } finally {
    await prisma.$disconnect();
  }
}
