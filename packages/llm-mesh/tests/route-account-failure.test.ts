import { describe, expect, it } from 'vitest';
import { classifyAccountFailure } from '../src/route-account-failure.js';

const failure = (error: unknown, committed = false) =>
  classifyAccountFailure(error, { committed });

describe('account failure classification', () => {
  it('rotates on HTTP 429 and on a trusted rate-limit code (T17)', () => {
    expect(failure(Object.assign(new Error('busy'), { status: 429, retryAfterMs: 5_000 })))
      .toMatchObject({
        action: 'rotate',
        classification: {
          reason: 'rate-limited', retryable: true, healthScope: 'account', retryAfterMs: 5_000,
        },
      });
    expect(failure(Object.assign(new Error('slow down'), { code: 'rate_limit' })).action)
      .toBe('rotate');
    expect(failure(Object.assign(new Error('slow down'), { code: 'RATE_LIMITED' })).action)
      .toBe('rotate');
  });

  it('recovers on 401 and on a verified invalid-auth 403', () => {
    expect(failure(Object.assign(new Error('no'), { status: 401 }))).toMatchObject({
      action: 'recover', classification: { reason: 'auth-failed', healthScope: 'account' },
    });
    expect(failure(Object.assign(new Error('no'), { status: 403, code: 'invalid_api_key' })).action)
      .toBe('recover');
  });

  it('fails closed on an unknown 403 without assuming auth or quota (T19)', () => {
    const classified = failure(Object.assign(new Error('Muse HTTP error (403)'), {
      status: 403, code: 'AUTHENTICATION_FAILED',
    }));
    expect(classified).toMatchObject({
      action: 'terminal',
      classification: { reason: 'permission-denied', retryable: false, healthScope: 'route' },
    });
    expect(classified.classification.reason).not.toBe('auth-failed');
    expect(classified.classification.reason).not.toBe('invalid-request');
  });

  it('never rotates on arbitrary quota-like text (T20)', () => {
    expect(failure(new Error('You hit your weekly quota, rate limit reached')).action)
      .toBe('terminal');
    expect(failure(Object.assign(new Error('weekly quota'), { status: 403 })).action)
      .toBe('terminal');
    expect(failure(Object.assign(new Error('nope'), {
      status: 400, code: 'quota_weekly_exceeded_free_text',
    })).action).toBe('terminal');
  });

  it('terminates on other 4xx including 408, 409 and 425 (T32)', () => {
    for (const status of [400, 404, 408, 409, 413, 422, 425]) {
      expect(failure(Object.assign(new Error('bad'), { status })).action).toBe('terminal');
    }
  });

  it('terminates content refusals even with a retry hint (T33)', () => {
    expect(failure(Object.assign(new Error('refused'), {
      status: 429, code: 'content_refusal', retryAfterMs: 1_000,
    })).action).toBe('terminal');
    expect(failure(Object.assign(new Error('filtered'), { finishReason: 'content_filter' })).action)
      .toBe('terminal');
  });

  it('keeps 5xx and network failures at provider scope (T37)', () => {
    expect(failure(Object.assign(new Error('down'), { status: 503 }))).toMatchObject({
      action: 'provider-failure',
      classification: { reason: 'provider-5xx', healthScope: 'provider-model' },
    });
    expect(failure(Object.assign(new TypeError('fetch failed'), { code: 'ECONNRESET' })))
      .toMatchObject({
        action: 'provider-failure',
        classification: { reason: 'network-unavailable' },
      });
  });

  it('fails closed on unknown errors, committed failures and cancellation', () => {
    expect(failure(new Error('boom')).action).toBe('terminal');
    expect(failure(Object.assign(new Error('busy'), { status: 429 }), true)).toMatchObject({
      action: 'terminal', classification: { committed: true },
    });
    const aborted = new Error('aborted');
    aborted.name = 'AbortError';
    expect(failure(aborted)).toMatchObject({
      action: 'terminal', classification: { reason: 'cancelled' },
    });
  });

  it('drops an invalid retryAfterMs instead of guessing', () => {
    const classified = failure(Object.assign(new Error('busy'), {
      status: 429, retryAfterMs: -5,
    }));
    expect(classified.classification.retryAfterMs).toBeUndefined();
  });
});
