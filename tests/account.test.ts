import request from 'supertest';
import crypto from 'crypto';
import { createApp } from '../src/app';
import prisma from '../src/lib/prisma';
import { adminService } from '../src/modules/admin/admin.service';

const app = createApp();
const PASSWORD = 'Test@1234!';
const created: string[] = [];

async function signUp(tag: string, extra: Record<string, unknown> = {}) {
  const email = `acct_${tag}_${Date.now()}@example.zw`;
  const res = await request(app).post('/api/v1/auth/register').send({ email, password: PASSWORD, fullName: `Acct ${tag}`, ...extra });
  expect(res.status).toBe(201);
  created.push(res.body.data.user.id);
  return { email, id: res.body.data.user.id as string, token: res.body.data.accessToken as string, refresh: res.body.data.refreshToken as string };
}

afterAll(async () => {
  await prisma.user.deleteMany({ where: { id: { in: created } } });
  await prisma.$disconnect();
});

describe('sign-up consent', () => {
  it('records when the terms were accepted', async () => {
    const u = await signUp('terms', { acceptedTerms: true });
    const row = await prisma.user.findUniqueOrThrow({ where: { id: u.id } });
    expect(row.termsAcceptedAt).toBeInstanceOf(Date);
  });
});

describe('account deletion', () => {
  it('lists what must be settled first, and refuses until it is', async () => {
    const u = await signUp('credit');
    await prisma.wallet.create({ data: { userId: u.id, balanceUsd: 5 } });

    const check = await request(app).get('/api/v1/users/me/deletion').set('Authorization', `Bearer ${u.token}`);
    expect(check.status).toBe(200);
    expect(check.body.data.canDelete).toBe(false);
    expect(check.body.data.blockers.join(' ')).toMatch(/\$5\.00 store credit/);

    const del = await request(app).delete('/api/v1/users/me').set('Authorization', `Bearer ${u.token}`).send({ password: PASSWORD });
    expect(del.status).toBe(409);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: u.id } })).status).toBe('ACTIVE');
  });

  it('needs the right password', async () => {
    const u = await signUp('wrongpw');
    const del = await request(app).delete('/api/v1/users/me').set('Authorization', `Bearer ${u.token}`).send({ password: 'Nope@1234' });
    expect(del.status).toBe(400);
  });

  it('erases personal data, keeps the row, and ends every session', async () => {
    const u = await signUp('gone');
    await prisma.address.create({ data: { userId: u.id, label: 'Home', line1: '1 Test Rd', city: 'Harare' } });

    const check = await request(app).get('/api/v1/users/me/deletion').set('Authorization', `Bearer ${u.token}`);
    expect(check.body.data).toEqual({ canDelete: true, blockers: [] });

    const del = await request(app).delete('/api/v1/users/me').set('Authorization', `Bearer ${u.token}`).send({ password: PASSWORD });
    expect(del.status).toBe(200);

    const row = await prisma.user.findUniqueOrThrow({ where: { id: u.id }, include: { profile: true } });
    expect(row.status).toBe('DELETED');
    expect(row.deletedAt).toBeInstanceOf(Date);
    expect(row.email).not.toBe(u.email);
    expect(row.phone).toBeNull();
    expect(row.profile?.fullName).toBe('Deleted user');
    expect(await prisma.address.count({ where: { userId: u.id } })).toBe(0);
    expect(await prisma.refreshToken.count({ where: { userId: u.id } })).toBe(0);

    // The old access token, the old refresh token and the old password all stop working
    expect((await request(app).get('/api/v1/users/me').set('Authorization', `Bearer ${u.token}`)).status).toBe(401);
    expect((await request(app).post('/api/v1/auth/refresh').send({ refreshToken: u.refresh })).status).toBe(401);
    expect((await request(app).post('/api/v1/auth/login').send({ email: u.email, password: PASSWORD })).status).toBe(401);
  });

  it('works from the web page without the app', async () => {
    const u = await signUp('web');
    expect((await request(app).get('/account/delete')).status).toBe(200);

    const unconfirmed = await request(app).post('/account/delete').type('form').send({ email: u.email, password: PASSWORD });
    expect(unconfirmed.status).toBe(400);

    const bad = await request(app).post('/account/delete').type('form').send({ email: u.email, password: 'Wrong@123', confirm: 'yes' });
    expect(bad.status).toBe(400);
    expect(bad.text).toContain('Email or password is incorrect');

    const ok = await request(app).post('/account/delete').type('form').send({ email: u.email, password: PASSWORD, confirm: 'yes' });
    expect(ok.status).toBe(200);
    expect(ok.text).toContain('Your account has been deleted');
    expect((await prisma.user.findUniqueOrThrow({ where: { id: u.id } })).status).toBe('DELETED');
  });
});

describe('suspension', () => {
  it('locks a suspended user out straight away, even with a valid access token', async () => {
    const u = await signUp('susp');
    expect((await request(app).get('/api/v1/users/me').set('Authorization', `Bearer ${u.token}`)).status).toBe(200);

    await adminService.setUserStatus(u.id, 'SUSPENDED');
    expect((await request(app).get('/api/v1/users/me').set('Authorization', `Bearer ${u.token}`)).status).toBe(403);
    expect((await request(app).post('/api/v1/auth/refresh').send({ refreshToken: u.refresh })).status).toBe(401);

    await adminService.setUserStatus(u.id, 'ACTIVE');
    expect((await request(app).get('/api/v1/users/me').set('Authorization', `Bearer ${u.token}`)).status).toBe(200);
  });
});

describe('public pages', () => {
  it('serves the privacy policy and terms', async () => {
    const privacy = await request(app).get('/legal/privacy');
    expect(privacy.status).toBe(200);
    expect(privacy.text).toContain('Privacy Policy');
    expect(privacy.text).toContain('Cyber and Data Protection Act');
    const terms = await request(app).get('/legal/terms');
    expect(terms.status).toBe(200);
    expect(terms.text).toContain('not a replacement for emergency services');
  });

  it('resets a password from the emailed link', async () => {
    const u = await signUp('reset');
    const token = crypto.randomBytes(32).toString('hex');
    await prisma.passwordResetToken.create({
      data: { userId: u.id, tokenHash: crypto.createHash('sha256').update(token).digest('hex'), expiresAt: new Date(Date.now() + 3_600_000) },
    });

    expect((await request(app).get('/reset-password?token=short')).status).toBe(400);
    expect((await request(app).get(`/reset-password?token=${token}`)).text).toContain('Choose a new password');

    const mismatch = await request(app).post('/reset-password').type('form').send({ token, password: 'Fresh@5678', confirm: 'Fresh@5679' });
    expect(mismatch.status).toBe(400);
    const weak = await request(app).post('/reset-password').type('form').send({ token, password: 'weakpass', confirm: 'weakpass' });
    expect(weak.status).toBe(400);

    const ok = await request(app).post('/reset-password').type('form').send({ token, password: 'Fresh@5678', confirm: 'Fresh@5678' });
    expect(ok.status).toBe(200);
    expect((await request(app).post('/api/v1/auth/login').send({ email: u.email, password: 'Fresh@5678' })).status).toBe(200);
  });

  it('health check reports the database', async () => {
    const res = await request(app).get('/api/v1/health');
    expect(res.status).toBe(200);
    expect(res.body.database).toBe('ok');
  });
});
