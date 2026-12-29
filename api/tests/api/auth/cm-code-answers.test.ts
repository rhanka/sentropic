import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/config/env', () => ({ env: { DISABLE_RATE_LIMIT: undefined } }));
const harness = vi.hoisted(() => ({ binding: undefined as never, tx: { hostTransaction: {} } as never, attempts: 0 }));
vi.mock('../../../src/services/identity/cm-auth-runtime', () => ({
  withAppCmAuth: (operation: (runner: unknown) => Promise<unknown>) => operation({
    request: async (work: never) => work(harness.binding, harness.tx),
    complete: async (_flow: string, work: never) => {
      harness.attempts += 1;
      try { return { committed: true, value: await work(harness.binding, harness.tx) }; }
      catch (error) { throw error; }
    },
  }),
}));
vi.mock('../../../src/services/identity/cm-host-scope', () => ({ assertCmHostHealthy: vi.fn() }));

import { admitEmailCodeAnswer, cmEmailHandlers } from '../../../src/routes/namespaces/auth/cm-email';
import { createEmailCodeAnswerLimiter } from '../../../src/middleware/auth-rate-limiters';

const verify = vi.fn(async ({ code }: { code: string }) => code === '123456'
  ? { valid: true, verificationToken: 'ticket-token' }
  : { valid: false, error: { code: 'invalid_or_expired_code', message: 'Verification code is invalid or expired.', status: 400 } });

const app = new Hono().post('/email/verify-code', cmEmailHandlers.verifyEmailCode!);
const postCode = (email: string, code: string) => app.request('/email/verify-code', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ email, code }),
});
const bodyOf = (email: string, code: string): ArrayBuffer =>
  new TextEncoder().encode(JSON.stringify({ email, code })).buffer as ArrayBuffer;

describe('email code answer budget', () => {
  beforeEach(() => {
    verify.mockClear();
    harness.attempts = 0;
    harness.binding = { emailVerification: { verifyEmailCode: verify, requestEmailCode: vi.fn() } } as never;
  });

  it('refuses the right code after ten wrong answers, before any transaction', async () => {
    const emails = ['Answers@Example.com', 'answers@example.com'];
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const response = await postCode(emails[attempt % emails.length]!, '000000');
      expect(response.status).toBe(400);
    }
    const refused = await postCode('answers@example.com', '123456');
    expect(refused.status).toBe(429);
    expect(refused.headers.get('retry-after')).not.toBeNull();
    const body = await refused.json();
    expect(body.error.code).toBe('rate_limited');
    expect(body.error.retryAfterSeconds).toBeGreaterThan(0);
    expect(body.error.retryAfterSeconds).toBeLessThanOrEqual(86_400);
    // The 11th answer never reached the handler or a transaction.
    expect(verify).toHaveBeenCalledTimes(10);
    expect(harness.attempts).toBe(10);
  });

  it('lets another mailbox answer while one mailbox is spent', async () => {
    const response = await postCode('fresh@example.com', '123456');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, verificationToken: 'ticket-token' });
  });

  it('counts nothing when limits are disabled or the body carries no address', () => {
    const disabled = createEmailCodeAnswerLimiter({ disabled: () => true });
    for (let attempt = 0; attempt < 15; attempt += 1) {
      admitEmailCodeAnswer(bodyOf('disabled@example.com', '000000'), disabled);
    }
    const enabled = createEmailCodeAnswerLimiter();
    expect(() => admitEmailCodeAnswer(new TextEncoder().encode('not json').buffer as ArrayBuffer, enabled)).not.toThrow();
    expect(() => admitEmailCodeAnswer(bodyOf('', '000000'), enabled)).not.toThrow();
    for (let attempt = 0; attempt < 10; attempt += 1) {
      admitEmailCodeAnswer(bodyOf(' Spaced@Example.com ', '000000'), enabled);
    }
    expect(() => admitEmailCodeAnswer(bodyOf('spaced@example.com', '123456'), enabled)).toThrow();
  });
});
