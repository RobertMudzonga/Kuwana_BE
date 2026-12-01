/**
 * Small public web pages served by the API (no JavaScript, so they work under the strict CSP):
 *   /legal/privacy, /legal/terms   linked from the app and the store listings
 *   /account/delete                account deletion without the app (Google Play requires a web option)
 *   /reset-password?token=…        the link in password-reset emails; works from any email app
 */
import express, { Router, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { env } from '../../config/env';
import { authService } from '../auth/auth.service';
import { accountService } from '../account/account.service';
import { passwordRule } from '../auth/auth.schema';
import { privacyHtml, termsHtml } from './legal';

const router = Router();
router.use(express.urlencoded({ extended: false, limit: '10kb' }));

const formLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_req, res) => { res.status(429).send(page('Too many attempts', '<h1>Too many attempts</h1><p>Please try again in 15 minutes.</p>')); },
});

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · Kuwana</title>
<style>
  :root { color-scheme: light; }
  body { margin: 0; background: #F8FAFC; color: #0F172A; font: 16px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
  main { max-width: 680px; margin: 0 auto; padding: 24px 16px 64px; }
  header { display: flex; align-items: center; gap: 10px; margin-bottom: 24px; font-weight: 700; letter-spacing: .08em; }
  header span { display: inline-grid; place-items: center; width: 28px; height: 28px; border-radius: 8px; background: #0F172A; color: #fff; }
  h1 { font-size: 28px; line-height: 1.2; margin: 0 0 8px; } h2 { font-size: 18px; margin: 28px 0 8px; }
  a { color: #0B66C3; } .muted { color: #64748B; } ul { padding-left: 20px; } li { margin: 4px 0; }
  .card { background: #fff; border: 1px solid #E2E8F0; border-radius: 12px; padding: 20px; margin-top: 16px; }
  label { display: block; font-weight: 600; margin: 14px 0 6px; }
  input { width: 100%; box-sizing: border-box; font: inherit; padding: 12px; border: 1px solid #E2E8F0; border-radius: 10px; background: #fff; }
  button { margin-top: 18px; width: 100%; font: inherit; font-weight: 600; padding: 12px; border: 0; border-radius: 10px; background: #0B66C3; color: #fff; cursor: pointer; }
  button.danger { background: #DC2626; }
  .error { background: #FEF2F2; border: 1px solid #FECACA; color: #991B1B; border-radius: 10px; padding: 12px; margin-top: 16px; }
  .ok { background: #F0FDF4; border: 1px solid #BBF7D0; color: #166534; border-radius: 10px; padding: 12px; margin-top: 16px; }
</style></head><body><main><header><span>K</span>KUWANA</header>${body}
<p class="muted" style="margin-top:40px;font-size:14px"><a href="/legal/privacy">Privacy</a> · <a href="/legal/terms">Terms</a> · <a href="mailto:${esc(env.SUPPORT_EMAIL)}">${esc(env.SUPPORT_EMAIL)}</a></p>
</main></body></html>`;
}

router.get('/legal/privacy', (_req: Request, res: Response) => { res.send(page('Privacy Policy', privacyHtml())); });
router.get('/legal/terms', (_req: Request, res: Response) => { res.send(page('Terms of Use', termsHtml())); });

// ── Account deletion ─────────────────────────────────────

const deleteForm = (message = '', email = '') => page('Delete your account', `
<h1>Delete your Kuwana account</h1>
<p>You can also do this in the app: <b>Profile → Privacy &amp; Security → Delete account</b>.</p>
<div class="card">
  <p><b>What happens:</b> your name, email, phone number, addresses, favourites and saved devices are erased, and you can no longer sign in. Order and payment records are kept without your name, because tax law requires it. This can’t be undone.</p>
  <p class="muted">Orders in progress, store credit, unpaid store earnings or a driver wallet balance must be settled first. We’ll tell you if anything is outstanding.</p>
  ${message}
  <form method="post" action="/account/delete">
    <label for="email">Email</label><input id="email" name="email" type="email" autocomplete="email" required value="${esc(email)}">
    <label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" required>
    <label><input type="checkbox" name="confirm" value="yes" required style="width:auto;margin-right:8px">I understand my account will be permanently deleted</label>
    <button class="danger" type="submit">Delete my account</button>
  </form>
  <p class="muted" style="font-size:14px">Forgot your password? Reset it in the app first, or email us.</p>
</div>`);

router.get('/account/delete', (_req: Request, res: Response) => { res.send(deleteForm()); });

router.post('/account/delete', formLimiter, async (req: Request, res: Response) => {
  const email = String(req.body?.email ?? '').slice(0, 200);
  const password = String(req.body?.password ?? '').slice(0, 200);
  if (req.body?.confirm !== 'yes') {
    res.status(400).send(deleteForm('<div class="error">Tick the box to confirm.</div>', email));
    return;
  }
  try {
    await accountService.deleteByCredentials(email, password);
    res.send(page('Account deleted', '<h1>Your account has been deleted</h1><p>Your personal information has been erased and you’ve been signed out everywhere. Thank you for using Kuwana.</p>'));
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Something went wrong. Please try again.';
    res.status(400).send(deleteForm(`<div class="error">${esc(msg)}</div>`, email));
  }
});

// ── Password reset (link from the email) ─────────────────

const resetForm = (token: string, message = '') => page('Choose a new password', `
<h1>Choose a new password</h1>
<div class="card">
  ${message}
  <form method="post" action="/reset-password">
    <input type="hidden" name="token" value="${esc(token)}">
    <label for="password">New password</label>
    <input id="password" name="password" type="password" autocomplete="new-password" minlength="8" required>
    <p class="muted" style="font-size:14px;margin:6px 0 0">At least 8 characters, with an uppercase letter and a number.</p>
    <label for="confirm">Repeat it</label>
    <input id="confirm" name="confirm" type="password" autocomplete="new-password" minlength="8" required>
    <button type="submit">Save new password</button>
  </form>
</div>`);

router.get('/reset-password', (req: Request, res: Response) => {
  const token = String(req.query.token ?? '');
  if (token.length < 20) {
    res.status(400).send(page('Link not valid', '<h1>This link isn’t valid</h1><p>Request a new reset link from the Kuwana app’s sign-in screen.</p>'));
    return;
  }
  res.send(resetForm(token));
});

router.post('/reset-password', formLimiter, async (req: Request, res: Response) => {
  const token = String(req.body?.token ?? '').slice(0, 200);
  const password = String(req.body?.password ?? '');
  if (password !== String(req.body?.confirm ?? '')) {
    res.status(400).send(resetForm(token, '<div class="error">The two passwords don’t match.</div>'));
    return;
  }
  const rule = passwordRule.safeParse(password);
  if (!rule.success) {
    res.status(400).send(resetForm(token, `<div class="error">${esc(rule.error.issues[0].message)}</div>`));
    return;
  }
  try {
    await authService.resetPassword(token, password);
    res.send(page('Password changed', '<h1>Password changed</h1><div class="ok">You can now sign in to the Kuwana app with your new password.</div>'));
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Something went wrong.';
    res.status(400).send(resetForm(token, `<div class="error">${esc(msg)}</div>`));
  }
});

export default router;
