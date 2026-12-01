/**
 * Admin team permissions.
 *
 * Every ADMIN can view the whole console. What they can change depends on their scopes:
 *   - no scopes  → super admin (everything, including the admin team itself)
 *   - OPS        → orders, dispatch, returns, drivers' day-to-day
 *   - FINANCE    → payouts, refunds, disputes, holds, exchange rates, cash-up
 *   - MODERATION → stores/providers/drivers approval and suspension, catalog, reviews, users
 *   - CONFIG     → fees, SLAs, zones, pickup points, promo codes, emergency directory, staff
 *   - SUPPORT    → read-only
 *
 * Only admin-area paths are checked; an admin's own shopping (orders, wallet, addresses) is not.
 * High-impact actions also need a reason, sent as the X-Audit-Reason header (or body.reason/note),
 * which is stored on the audit log entry.
 */
export type AdminScope = 'OPS' | 'FINANCE' | 'MODERATION' | 'CONFIG' | 'SUPPORT';
export const ADMIN_SCOPES: AdminScope[] = ['OPS', 'FINANCE', 'MODERATION', 'CONFIG', 'SUPPORT'];

/** Paths are matched without the /api/v1 prefix. First match wins. 'SUPER' = super admin only. */
const AREAS: Array<[RegExp, AdminScope | 'SUPER']> = [
  [/^\/console\/team/, 'SUPER'],
  [/^\/ops\/admin\/staff/, 'CONFIG'],
  // Finance
  [/^\/control\/(disbursements|refunds|disputes)/, 'FINANCE'],
  [/^\/control\/(orders|stores)\/[^/]+\/payout-hold/, 'FINANCE'],
  [/^\/admin\/orders\/[^/]+\/refund/, 'FINANCE'],
  [/^\/admin\/payments/, 'FINANCE'],
  [/^\/currency\/rates/, 'FINANCE'],
  [/^\/ops\/cod/, 'FINANCE'],
  [/^\/drivers\/admin\/(withdrawals|[^/]+\/wallet)/, 'FINANCE'],
  [/^\/merchant\/admin\/payouts/, 'FINANCE'],
  [/^\/console\/(payments|ledger|wallets)/, 'FINANCE'],
  // Moderation
  [/^\/catalog\/admin/, 'MODERATION'],
  [/^\/catalog\/(products|categories|brands)/, 'MODERATION'],
  [/^\/sellers\/[^/]+\/kyc/, 'MODERATION'],
  [/^\/control\/(stores|branches|products)/, 'MODERATION'],
  [/^\/admin\/(users|providers|services)/, 'MODERATION'],
  [/^\/drivers\/admin/, 'MODERATION'],
  [/^\/console\/users/, 'MODERATION'],
  // Config
  [/^\/control\/(cities|suburbs|zones|pickup-points)/, 'CONFIG'],
  [/^\/market\/(settings|delivery-fees)/, 'CONFIG'],
  [/^\/admin\/(settings|promo-codes)/, 'CONFIG'],
  [/^\/emergency\/alerts/, 'OPS'],
  [/^\/emergency/, 'CONFIG'],
  [/^\/console\/emergency/, 'CONFIG'],
  // Ops (the rest of the admin area)
  [/^\/(control|console|admin|ops|returns)\//, 'OPS'],
];

/** The scope a write to this path needs, or null if it isn't an admin-area path */
export function scopeForPath(path: string): AdminScope | 'SUPER' | null {
  for (const [re, scope] of AREAS) if (re.test(path)) return scope;
  return null;
}

export function canWrite(scopes: string[] | undefined, needed: AdminScope | 'SUPER'): boolean {
  if (!scopes || scopes.length === 0) return true; // super admin
  if (needed === 'SUPER') return false;
  return scopes.includes(needed);
}

/** What each admin can change, for the app to grey out buttons */
export function permissions(scopes: string[]) {
  const all = scopes.length === 0;
  return {
    superAdmin: all,
    readOnly: !all && scopes.every((s) => s === 'SUPPORT'),
    ops: all || scopes.includes('OPS'),
    finance: all || scopes.includes('FINANCE'),
    moderation: all || scopes.includes('MODERATION'),
    config: all || scopes.includes('CONFIG'),
  };
}

/**
 * High-impact writes: a reason is required, and the app shows `effect` in the confirmation.
 * Matched against method + path (without /api/v1).
 */
const NEEDS_REASON: Array<{ method: string; re: RegExp; effect: string }> = [
  { method: 'POST', re: /^\/console\/orders\/[^/]+\/cancel$/, effect: 'Cancels every open parcel on the order. Paid orders are refunded to the buyer’s wallet or by hand; drivers are released.' },
  { method: 'POST', re: /^\/control\/dispatch\/[^/]+\/cancel$/, effect: 'Cancels this parcel and refunds the buyer for it. The store and driver are told.' },
  { method: 'POST', re: /^\/control\/disputes\/[^/]+\/resolve$/, effect: 'Settles the return. A refund goes to the buyer and may be charged back to the store.' },
  { method: 'POST', re: /^\/admin\/orders\/[^/]+\/refund$/, effect: 'Refunds the buyer. Card refunds go through the gateway; others must be paid by hand.' },
  { method: 'PATCH', re: /^\/admin\/users\/[^/]+\/status$/, effect: 'Changes whether this person can sign in. Suspending signs them out everywhere within 30 seconds.' },
  { method: 'PATCH', re: /^\/admin\/providers\/[^/]+\/approval$/, effect: 'Changes whether this provider can trade on Kuwana.' },
  { method: 'PATCH', re: /^\/sellers\/[^/]+\/kyc$/, effect: 'Changes whether this store can sell. Rejected or suspended stores disappear from search.' },
  { method: 'POST', re: /^\/drivers\/admin\/[^/]+\/(suspend|reject)$/, effect: 'Takes this driver off the job board. Their open jobs are not reassigned automatically.' },
  { method: 'POST', re: /^\/control\/(orders|stores)\/[^/]+\/payout-hold$/, effect: 'Freezes or releases payouts. Held money stays in the store’s balance.' },
  { method: 'PATCH', re: /^\/market\/settings$/, effect: 'Changes fees, limits or SLA timers for every new order straight away.' },
  { method: 'PUT', re: /^\/market\/delivery-fees$/, effect: 'Replaces the distance fee table for every new quote.' },
  { method: 'PUT', re: /^\/control\/cities\/[^/]+\/zone-pricing$/, effect: 'Replaces the zone price matrix for this town.' },
  { method: 'PATCH', re: /^\/admin\/settings$/, effect: 'Changes commission, service fee or tax on food & service orders.' },
  { method: 'POST', re: /^\/currency\/rates$/, effect: 'Sets the ZiG rate used for every new price and order.' },
  { method: 'PUT', re: /^\/console\/team\//, effect: 'Changes what this admin can see and do.' },
];

export function reasonRule(method: string, path: string) {
  return NEEDS_REASON.find((r) => r.method === method && r.re.test(path)) ?? null;
}
