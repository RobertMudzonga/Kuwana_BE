/**
 * High-impact admin actions need a reason (X-Audit-Reason). Tests that aren't about reasons
 * get a default one; a test can still send its own, or '' to check the requirement.
 */
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { Test } = require('supertest');

const originalEnd = Test.prototype.end;
Test.prototype.end = function end(this: { _header?: Record<string, string>; set: (k: string, v: string) => void }, ...args: unknown[]) {
  if (!this._header || !('x-audit-reason' in this._header)) this.set('X-Audit-Reason', 'Automated test');
  return originalEnd.apply(this, args);
};
