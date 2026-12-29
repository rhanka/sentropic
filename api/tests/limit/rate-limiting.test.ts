import { randomUUID } from 'node:crypto';
import { describe, it, expect } from 'vitest';
import { httpRequest } from '../utils/test-helpers';
import { generateTestVerificationToken } from '../utils/auth-helper';

describe('Rate Limiting Tests', () => {
  it('does not rate limit auth endpoints when disabled (dev)', async () => {
    if (!process.env.DISABLE_RATE_LIMIT || process.env.DISABLE_RATE_LIMIT === 'false' || process.env.DISABLE_RATE_LIMIT === '0') {
      return;
    }
    const responses = [];
    for (let i = 0; i < 15; i++) {
      const response = await httpRequest('/api/v1/auth/login/options', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: `test${i}@example.com` }),
      });
      responses.push(response);
    }

    const rateLimited = responses.filter(res => res.status === 429);
    expect(rateLimited.length).toBe(0);
  });

  it('should enforce rate limiting on auth login options', async () => {
    // Rate limiting is disabled by default in test env (see env.ts: NODE_ENV=test => DISABLE_RATE_LIMIT=true)
    // so this test is only meaningful when explicitly enabled.
    if (process.env.DISABLE_RATE_LIMIT && process.env.DISABLE_RATE_LIMIT !== 'false' && process.env.DISABLE_RATE_LIMIT !== '0') {
      return;
    }
    // Make multiple rapid requests to trigger rate limiting
    const responses = [];
    for (let i = 0; i < 121; i++) { // More than the shared 120 per minute limit
      const response = await httpRequest('/api/v1/auth/login/options', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'test@example.com' }),
      });
      responses.push(response);
      
      // Small delay to ensure requests are processed
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    
    // Should get some 429 responses due to rate limiting
    const rateLimitedResponses = responses.filter(res => res.status === 429);
    expect(rateLimitedResponses.length).toBeGreaterThan(0);
  });

  it('should refuse register options without proof, without rate limiting them', async () => {
    if (process.env.DISABLE_RATE_LIMIT && process.env.DISABLE_RATE_LIMIT !== 'false' && process.env.DISABLE_RATE_LIMIT !== '0') {
      return;
    }
    const responses = [];
    for (let i = 0; i < 5; i++) {
      const response = await httpRequest('/api/v1/auth/register/options', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: `test${i}@example.com` }),
      });
      responses.push(response);
    }

    // No proof means 403 every time; the shared caps are far from exhausted.
    for (const response of responses) {
      expect(response.status).toBe(403);
      const body = await response.json();
      expect(body.error.code).toBe('email_verification_required');
    }
    expect(responses.filter(res => res.status === 429)).toHaveLength(0);
  });

  it('should enforce rate limiting on magic link requests', async () => {
    if (process.env.DISABLE_RATE_LIMIT && process.env.DISABLE_RATE_LIMIT !== 'false' && process.env.DISABLE_RATE_LIMIT !== '0') {
      return;
    }
    // One mailbox: the per-mailbox mail quota admits 3 mails per 10 minutes.
    // A new one for each run, so the suite can run again on the same database.
    const email = `limited-${randomUUID()}@example.com`;
    const responses = [];
    for (let i = 0; i < 5; i++) {
      const response = await httpRequest('/api/v1/auth/magic-link/request', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email }),
      });
      responses.push(response);
    }

    expect(responses.slice(0, 3).map(res => res.status)).toEqual([200, 200, 200]);
    const refused = responses.slice(3);
    expect(refused.map(res => res.status)).toEqual([429, 429]);
    const body = await refused[0]!.json();
    expect(body.error.code).toBe('rate_limited');
    expect(body.error.retryAfterSeconds).toBeGreaterThan(0);
    expect(body.error.retryAfterSeconds).toBeLessThanOrEqual(600);
  });
});
