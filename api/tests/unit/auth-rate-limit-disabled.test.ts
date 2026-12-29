import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../src/config/env', () => ({ env: { DISABLE_RATE_LIMIT: 'true' } }));

import { applyAuthRateLimiters } from '../../src/middleware/auth-rate-limiters';

describe('auth rate limiters with DISABLE_RATE_LIMIT', () => {
  it('mounts no auth limiter even beyond the shared cap (product app and standalone IdP)', async () => {
    const app = new Hono();
    applyAuthRateLimiters(app);
    app.all('*', (c) => c.json({ ok: true }));

    for (let attempt = 0; attempt < 601; attempt += 1) {
      const response = await app.request('/api/v1/auth/register/verify', { method: 'POST' });
      expect(response.status).toBe(200);
      expect(response.headers.get('retry-after')).toBeNull();
    }
  });
});
