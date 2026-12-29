import { createHash } from 'node:crypto';

import type { Hono, MiddlewareHandler } from 'hono';

import { env } from '../config/env';
import { logger } from '../logger';
import { revocationPath } from '../services/auth/remote-revocation-transport';

/**
 * Auth rate limiters, shared by every app that mounts a router from `createAuthRouter`.
 *
 * These MUST live outside `api/src/app.ts`: the standalone IdP
 * (`apps/auth-idp/idp-app.ts`) builds its own `new Hono()` and mounts the factory router
 * directly, so it never instantiates the product app. Declaring the limiters only
 * on the product app left `auth.sent-tech.ca` — a public host serving
 * `/api/v1/auth/{login,register,magic-link}/*` against the same `users` table —
 * with no rate limiting at all.
 *
 * Caps are shared by every caller (see `createSharedAuthRateLimiter`): no key
 * is derived from the visitor address or from forwarding headers.
 */

/** Stable 429 body for every auth limit: no address or email is echoed back. */
export const registerRateLimitedBody = (retryAfterSeconds: number) => ({
  error: {
    code: 'rate_limited',
    message: 'Too many attempts. Try again later.',
    retryAfterSeconds: Math.max(1, Math.ceil(retryAfterSeconds)),
  },
});

interface FixedWindowBucket { start: number; count: number }
export type RateLimitHit =
  | { allowed: true; retryAfterSeconds: 0 }
  | { allowed: false; retryAfterSeconds: number; windowEndMs: number };

/**
 * Log each refusal window once. The key is the exact end of the window: the wait
 * is rounded at each refusal, so an end rebuilt from it can differ by a second.
 */
export const createRefusalLogger = (limiter: string, message: string) => {
  const loggedEnds = new Set<number>();
  return (hit: Extract<RateLimitHit, { allowed: false }>, nowMs: number = Date.now()): void => {
    for (const end of loggedEnds) if (end < nowMs) loggedEnds.delete(end);
    if (loggedEnds.has(hit.windowEndMs)) return;
    loggedEnds.add(hit.windowEndMs);
    logger.warn({ limiter, retryAfterSeconds: hit.retryAfterSeconds }, message);
  };
};

/** Fixed-window counter (same in-memory, per-process model as hono-rate-limiter). */
export const createFixedWindowCounter = (windowMs: number, now: () => number = () => Date.now()) => {
  const buckets = new Map<string, FixedWindowBucket>();
  return (key: string, limit: number): RateLimitHit => {
    const at = now();
    if (buckets.size > 4096) {
      for (const [name, bucket] of buckets) if (at - bucket.start >= windowMs) buckets.delete(name);
    }
    let bucket = buckets.get(key);
    if (!bucket || at - bucket.start >= windowMs) {
      bucket = { start: at, count: 0 };
      buckets.set(key, bucket);
    }
    if (bucket.count >= limit) {
      const windowEndMs = bucket.start + windowMs;
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((windowEndMs - at) / 1000)), windowEndMs };
    }
    bucket.count += 1;
    return { allowed: true, retryAfterSeconds: 0 };
  };
};

export const AUTH_ALL_LIMIT_PER_MIN = 600;
export const AUTH_LOGIN_LIMIT_PER_MIN = 120;
export const AUTH_MAIL_REQUEST_LIMIT_PER_10_MIN = 60;
export const AUTH_CODE_ANSWER_SHARED_LIMIT_PER_10_MIN = 120;

/** Set by the first (tightest) cap of a request, so a wider one does not replace its header. */
const POLICY_KEY = 'authRateLimitPolicy';

const isOAuthPath = (path: string): boolean => /(?:^|\/)oauth(?:\/|$)/.test(path);

/**
 * One shared bucket for every caller: the key is fixed here and no request
 * header can mint a fresh bucket. Refusals keep the OAuth error form (`error`
 * as a string) on `/oauth/*` paths.
 */
export const createSharedAuthRateLimiter = (options: {
  limit: number; windowMs: number; name: string; now?: () => number;
}): MiddlewareHandler => {
  const windowSeconds = Math.max(1, Math.round(options.windowMs / 1000));
  let bucket: FixedWindowBucket | undefined;
  const warnedStarts = new Set<number>();
  return async (c, next) => {
    const at = options.now?.() ?? Date.now();
    if (!bucket || at - bucket.start >= options.windowMs) bucket = { start: at, count: 0 };
    const policy = `${options.limit};w=${windowSeconds}`;
    if (c.get(POLICY_KEY) === undefined) {
      c.set(POLICY_KEY, policy);
      c.header('ratelimit-policy', policy);
    }
    if (bucket.count >= options.limit) {
      c.header('ratelimit-policy', policy);
      const retryAfterSeconds = Math.max(1, Math.ceil((bucket.start + options.windowMs - at) / 1000));
      if (!warnedStarts.has(bucket.start)) {
        warnedStarts.add(bucket.start);
        for (const start of warnedStarts) {
          if (at - start >= options.windowMs) warnedStarts.delete(start);
        }
        logger.warn({ limiter: options.name, retryAfterSeconds }, 'Auth shared rate limit refusal');
      }
      if (isOAuthPath(c.req.path)) {
        return c.json(
          { error: 'temporarily_unavailable', error_description: 'Too many requests. Try again later.' },
          429, { 'Retry-After': String(retryAfterSeconds), 'Cache-Control': 'no-store', Pragma: 'no-cache' },
        );
      }
      return c.json(registerRateLimitedBody(retryAfterSeconds), 429, {
        'Retry-After': String(registerRateLimitedBody(retryAfterSeconds).error.retryAfterSeconds),
      });
    }
    bucket.count += 1;
    return next();
  };
};

export type VerifiedRegisterKind = 'options' | 'verify';

/**
 * Per-verified-address budget for passkey registration, consumed only AFTER the handler
 * has established a valid proof (email-verification ticket or invite token bound to that
 * address) — never keyed on the unverified email in the request body. Ten calls of each
 * kind per 10 minutes absorbs hesitations and retries; the 11th is refused, and the wait
 * ends well inside the 15-minute life of the email proof.
 */
export const createVerifiedRegisterLimiter = (options: {
  limitPerKind?: number; windowMs?: number; disabled?: () => boolean; now?: () => number;
} = {}) => {
  const limit = options.limitPerKind ?? 10;
  const windowMs = options.windowMs ?? 10 * 60 * 1000;
  const counter = createFixedWindowCounter(windowMs, options.now);
  return {
    consume(kind: VerifiedRegisterKind, verifiedEmail: string): RateLimitHit {
      if (options.disabled?.()) return { allowed: true, retryAfterSeconds: 0 };
      return counter(`${kind}:${verifiedEmail.trim().toLowerCase()}`, limit);
    },
  };
};
export const verifiedRegisterLimiter = createVerifiedRegisterLimiter({
  disabled: () => Boolean(env.DISABLE_RATE_LIMIT),
});

export const EMAIL_CODE_ANSWER_WINDOW_MS = 24 * 60 * 60 * 1000;
export const EMAIL_CODE_ANSWER_LIMIT = 10;

/**
 * Guessing budget for email-code answers, counted before the transaction (which
 * rolls a wrong answer back and may run again). The key is the SHA-256 of the
 * normalized address, never the address itself: ten answers, right or wrong,
 * per mailbox per day.
 */
export interface EmailCodeAnswerLimiter {
  consume(email: string): RateLimitHit;
}
export const createEmailCodeAnswerLimiter = (options: {
  limit?: number; windowMs?: number; disabled?: () => boolean; now?: () => number;
} = {}): EmailCodeAnswerLimiter => {
  const counter = createFixedWindowCounter(options.windowMs ?? EMAIL_CODE_ANSWER_WINDOW_MS, options.now);
  const limit = options.limit ?? EMAIL_CODE_ANSWER_LIMIT;
  return {
    consume(email: string): RateLimitHit {
      if (options.disabled?.()) return { allowed: true, retryAfterSeconds: 0 };
      const key = createHash('sha256').update(email.trim().toLowerCase()).digest('hex');
      return counter(key, limit);
    },
  };
};
export const emailCodeAnswerLimiter: EmailCodeAnswerLimiter = createEmailCodeAnswerLimiter({
  disabled: () => Boolean(env.DISABLE_RATE_LIMIT),
});

export const MAIL_REQUEST_LIMIT_PER_DAY = 20;

/**
 * The address without its `+tag`: all its forms reach one mailbox. Only a key for
 * the mail request count below; accounts and proofs keep the full address.
 */
export const mailboxCountKey = (email: string): string => {
  const normalized = email.trim().toLowerCase();
  const at = normalized.lastIndexOf('@');
  const plus = normalized.indexOf('+');
  return plus > 0 && plus < at ? normalized.slice(0, plus) + normalized.slice(at) : normalized;
};

/** Mail requests (codes and links together) per mailbox per day, on the hashed count key. */
export const mailRequestLimiter: EmailCodeAnswerLimiter = createEmailCodeAnswerLimiter({
  limit: MAIL_REQUEST_LIMIT_PER_DAY, disabled: () => Boolean(env.DISABLE_RATE_LIMIT),
});

/**
 * Register the shared auth caps on an app that mounts a router from `createAuthRouter`
 * under `/api/v1/auth`. Caps are sized for the pod and shared by every caller (no
 * per-address key): the general cap covers all Auth routes including session checks
 * and both OAuth mounts, tighter caps cover sign-in starts and mail traffic, and
 * the revocation POST keeps its own per-client budget after authentication.
 * Most specific routes mount first. No-op when `DISABLE_RATE_LIMIT` is set.
 */
export const applyAuthRateLimiters = (app: Hono): void => {
  if (env.DISABLE_RATE_LIMIT) return;

  const all = createSharedAuthRateLimiter({
    limit: AUTH_ALL_LIMIT_PER_MIN, windowMs: 60_000, name: 'auth_all',
  });
  const signInStarts = createSharedAuthRateLimiter({
    limit: AUTH_LOGIN_LIMIT_PER_MIN, windowMs: 60_000, name: 'auth_login',
  });
  const mailRequests = createSharedAuthRateLimiter({
    limit: AUTH_MAIL_REQUEST_LIMIT_PER_10_MIN, windowMs: 600_000, name: 'auth_mail_requests',
  });
  const codeAnswers = createSharedAuthRateLimiter({
    limit: AUTH_CODE_ANSWER_SHARED_LIMIT_PER_10_MIN, windowMs: 600_000, name: 'auth_code_answers',
  });

  app.use('/api/v1/auth/login/*', signInStarts);
  // Listing the providers starts no sign-in and writes nothing: general cap only.
  app.use('/api/v1/auth/federation/*', (c, next) => c.req.method === 'GET'
    && c.req.path === '/api/v1/auth/federation/providers' ? next() : signInStarts(c, next));
  app.use('/api/v1/auth/device/code', signInStarts);
  app.use('/api/v1/auth/email/verify-request', mailRequests);
  app.use('/api/v1/auth/magic-link/request', mailRequests);
  app.use('/api/v1/auth/email/verify-code', codeAnswers);
  // The exact S2S POST applies its own client budget after token and MAC verification.
  app.use('/api/v1/auth/*', (c, next) => c.req.method === 'POST' && c.req.path === revocationPath
    ? next() : all(c, next));
  app.use('/api/v1/oauth/*', all);
};
