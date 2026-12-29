// Wiring contract: the standalone IdP mounts the SAME auth rate limiters as the
// product app (shared applyAuthRateLimiters), so /auth/register/* is covered on
// both hosts with no IdP-local copy to drift.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (relative: string) => readFileSync(new URL(relative, import.meta.url), 'utf8');

describe('auth rate limiter wiring', () => {
  it('applies the shared limiters in the standalone IdP app', () => {
    expect(read('../idp-app.ts')).toContain('applyAuthRateLimiters(app)');
  });

  it('applies the same shared limiters in the product app', () => {
    expect(read('../../../api/src/app.ts')).toContain('applyAuthRateLimiters(app)');
  });

  it('mounts the register limiter, not the old 3/hour bucket', () => {
    const limiters = read('../../../api/src/middleware/auth-rate-limiters.ts');
    expect(limiters).toContain("app.use('/api/v1/auth/register/*', authRegisterRateLimiter)");
    expect(limiters).not.toContain('limit: 3,\n  standardHeaders');
  });
});
