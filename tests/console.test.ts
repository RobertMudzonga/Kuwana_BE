import request from 'supertest';
import { createApp } from '../src/app';
import prisma from '../src/lib/prisma';
import { generateAccessToken } from '../src/middleware/auth.middleware';
import { invalidateMarketSettings } from '../src/modules/market/market.settings';

/**
 * Admin console: permissions by scope, reason codes on high-impact changes,
 * the append-only audit log, and the console read endpoints.
 */
const app = createApp();
const api = '/api/v1';
const stamp = Date.now();
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const created: string[] = [];

async function admin(label: string, scopes: ('OPS' | 'FINANCE' | 'MODERATION' | 'CONFIG' | 'SUPPORT')[]) {
  const email = `console_${label}_${stamp}@kuwana.test`;
  const u = await prisma.user.create({ data: { email, passwordHash: 'x', role: 'ADMIN', adminScopes: scopes, profile: { create: { fullName: `Console ${label}` } } } });
  created.push(u.id);
  return { id: u.id, token: generateAccessToken({ sub: u.id, role: 'ADMIN', email }) };
}

let superAdmin: { id: string; token: string };
let support: { id: string; token: string };
let finance: { id: string; token: string };
let config: { id: string; token: string };
let codFee: number;

beforeAll(async () => {
  superAdmin = await admin('super', []);
  support = await admin('support', ['SUPPORT']);
  finance = await admin('finance', ['FINANCE']);
  config = await admin('config', ['CONFIG']);
  codFee = Number((await prisma.marketSettings.findUniqueOrThrow({ where: { id: 1 } })).codFeeUsd);
});

afterAll(async () => {
  await prisma.marketSettings.update({ where: { id: 1 }, data: { codFeeUsd: codFee } });
  invalidateMarketSettings();
  await prisma.emergencyContact.deleteMany({ where: { label: { startsWith: `Console test ${stamp}` } } });
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('kuwana.ledger_maintenance', 'on', true)`; // audit log is append-only
    await tx.auditLog.deleteMany({ where: { actorId: { in: created } } });
  });
  await prisma.user.deleteMany({ where: { email: { startsWith: `console_new_${stamp}` } } });
  await prisma.user.deleteMany({ where: { id: { in: created } } });
  await prisma.$disconnect();
});

describe('Admin permissions', () => {
  it('lets every admin read the console', async () => {
    for (const a of [support, finance, config]) {
      expect((await request(app).get(`${api}/console/overview?days=7`).set(auth(a.token))).status).toBe(200);
    }
    const me = await request(app).get(`${api}/console/me`).set(auth(support.token));
    expect(me.body.data.can).toMatchObject({ readOnly: true, config: false, superAdmin: false });
  });

  it('only lets the right scope change things', async () => {
    const change = (t: string) => request(app).patch(`${api}/market/settings`).set(auth(t)).set('X-Audit-Reason', 'Console test change').send({ codFeeUsd: codFee });
    expect((await change(support.token)).status).toBe(403);
    expect((await change(finance.token)).status).toBe(403);
    expect((await change(config.token)).status).toBe(200);
    expect((await change(superAdmin.token)).status).toBe(200);
  });

  it('keeps the admin team for super admins', async () => {
    const body = { email: `console_new_${stamp}@kuwana.test`, fullName: 'New Admin', password: 'Support@12345!', scopes: ['SUPPORT'] };
    expect((await request(app).post(`${api}/console/team`).set(auth(config.token)).send(body)).status).toBe(403);
    const add = await request(app).post(`${api}/console/team`).set(auth(superAdmin.token)).send(body);
    expect(add.status).toBe(201);
    const edit = await request(app).put(`${api}/console/team/${add.body.data.id}`).set(auth(superAdmin.token)).set('X-Audit-Reason', 'Promoted to finance').send({ scopes: ['FINANCE'] });
    expect(edit.status).toBe(200);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: add.body.data.id } })).adminScopes).toEqual(['FINANCE']);
  });

  it('does not block an admin’s own shopping', async () => {
    expect((await request(app).post(`${api}/market/checkout/quote`).set(auth(support.token)).send({})).status).not.toBe(403);
  });
});

describe('Reason codes and the audit log', () => {
  it('asks for a reason, says what will happen, and records the reason', async () => {
    const none = await request(app).patch(`${api}/market/settings`).set(auth(superAdmin.token)).set('X-Audit-Reason', '').send({ codFeeUsd: codFee });
    expect(none.status).toBe(428);
    expect(none.body).toMatchObject({ code: 'REASON_REQUIRED' });
    expect(none.body.effect).toMatch(/every new order/);

    const reason = `Aligning COD fee ${stamp}`;
    expect((await request(app).patch(`${api}/market/settings`).set(auth(superAdmin.token)).set('X-Audit-Reason', reason).send({ codFeeUsd: codFee })).status).toBe(200);
    await new Promise((r) => setTimeout(r, 200));
    const log = await request(app).get(`${api}/console/audit`).query({ q: reason }).set(auth(support.token));
    expect(log.body.data.items[0]).toMatchObject({ reason, action: 'SETTINGS_UPDATED', actor: { id: superAdmin.id } });
    expect(log.body.data.items[0].changes).toMatchObject({ codFeeUsd: codFee });
  });

  it('logs admin writes that have no specific audit entry', async () => {
    const add = await request(app).post(`${api}/console/emergency`).set(auth(config.token)).send({ label: `Console test ${stamp}`, phone: '0242 700 000', category: 'medical' });
    expect(add.status).toBe(201);
    expect((await request(app).post(`${api}/console/emergency/${add.body.data.id}/verify`).set(auth(config.token))).body.data.verifiedAt).toBeTruthy();
    await new Promise((r) => setTimeout(r, 200));
    expect(await prisma.auditLog.count({ where: { actorId: config.id, action: 'EMERGENCY_CONTACT_UPDATED' } })).toBe(2);

    // Changing the number clears the check
    const edit = await request(app).put(`${api}/console/emergency/${add.body.data.id}`).set(auth(config.token)).send({ label: `Console test ${stamp}`, phone: '0242 700 001', category: 'medical' });
    expect(edit.body.data.verifiedAt).toBeNull();
  });

  it('cannot be edited or deleted', async () => {
    const entry = await prisma.auditLog.findFirstOrThrow({ where: { actorId: superAdmin.id } });
    await expect(prisma.auditLog.delete({ where: { id: entry.id } })).rejects.toThrow(/append-only/);
    await expect(prisma.auditLog.update({ where: { id: entry.id }, data: { metadata: { reason: 'edited' } } })).rejects.toThrow(/append-only/);
  });
});

describe('Console reads', () => {
  it('returns the command centre, search and directories', async () => {
    const t = auth(support.token);
    const ov = await request(app).get(`${api}/console/overview?days=14`).set(t);
    expect(ov.body.data.trends.daily).toHaveLength(14);
    expect(ov.body.data.kpis).toHaveProperty('slaBreaches');
    expect((await request(app).get(`${api}/console/health`).set(t)).body.data.db.ok).toBe(true);
    expect((await request(app).get(`${api}/console/search?q=console_super_${stamp}`).set(t)).body.data.results[0]).toMatchObject({ type: 'user', id: superAdmin.id });
    for (const p of ['map', 'orders?payment=COD', 'sla/accept', 'drivers', 'approvals', 'branches', 'buybox', 'users?verified=no', 'payments', 'ledger/sellers', 'wallets', 'refunds', 'team']) {
      expect([p, (await request(app).get(`${api}/console/${p}`).set(t)).status]).toEqual([p, 200]);
    }
    expect((await request(app).get(`${api}/console/overview?days=5`).set(t)).status).toBe(422);
  });
});
