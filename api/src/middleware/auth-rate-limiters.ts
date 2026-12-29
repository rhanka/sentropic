import { createHash } from 'node:crypto';

import type { Context, Hono, MiddlewareHandler } from 'hono';
import { rateLimiter } from 'hono-rate-limiter';

import { env } from '../config/env';
import { logger } from '../logger';
import { resolveClientIp } from '../utils/client-ip';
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
 * Keys come from `resolveClientIp`, never from a raw `X-Forwarded-For` read: that
 * header is caller-controlled unless a proxy we operate overwrites it, so keying on
 * it lets a caller mint a fresh bucket per request.
 */

const ipKey = (c: Parameters<Parameters<typeof rateLimiter>[0]['keyGenerator']>[0]) =>
  resolveClientIp(c as never);

export const authSessionRateLimiter = rateLimiter({
  windowMs: 60 * 1000, // 1 minute
  limit: 30, // very permissive: session checks fire on every page load
  standardHeaders: 'draft-7',
  keyGenerator: ipKey,
});

export const authLoginRateLimiter = rateLimiter({
  windowMs: 60 * 1000, // 1 minute
  limit: 10,
  standardHeaders: 'draft-7',
  keyGenerator: ipKey,
});

export const authRateLimiter = rateLimiter({
  windowMs: 15 * 60 * 1000, // 15 minutes
  // Catch-all for the OAuth authorization flow (authorize + consent/decision +
  // userinfo/revoke) — routes NOT covered by a specific limiter above. One login
  // makes ~2-3 calls here, so 10/15min throttled a normal login to ~3 before
  // "Too many requests". Raised to 40/15min: a sane per-client budget for the
  // auth flow with retries. INTERIM caveat: preprod sits behind an L4 LB that
  // SNATs the source (see utils/client-ip resolveClientIp; BR-#456), so this
  // bucket is currently SHARED across all clients (one counter for everyone).
  // Once proxy-protocol delivers the real client IP (#456), keying becomes
  // per-client and this limit can be reviewed/re-tightened.
  limit: 40,
  standardHeaders: 'draft-7',
  keyGenerator: ipKey,
});

/** Stable 429 body for registration limits: no address or email is echoed back. */
export const registerRateLimitedBody = (retryAfterSeconds: number) => ({
  error: {
    code: 'rate_limited',
    message: 'Too many registration attempts. Try again later.',
    retryAfterSeconds: Math.max(1, Math.ceil(retryAfterSeconds)),
  },
});

interface FixedWindowBucket { start: number; count: number }
export interface RateLimitHit { allowed: boolean; retryAfterSeconds: number }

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
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((bucket.start + windowMs - at) / 1000)) };
    }
    bucket.count += 1;
    return { allowed: true, retryAfterSeconds: 0 };
  };
};

export const AUTH_ALL_LIMIT_PER_MIN = 600;
export const AUTH_LOGIN_LIMIT_PER_MIN = 120;
export const AUTH_MAIL_REQUEST_LIMIT_PER_10_MIN = 60;
export const AUTH_CODE_ANSWER_SHARED_LIMIT_PER_10_MIN = 120;

const isOAuthPath = (path: string): boolean => /(?:^|\/)oauth(?:\/|$)/.test(path);

/**
 * One shared bucket for every caller: a per-address key would either be shared anyway
 * or trust caller-controlled forwarding headers. The key is therefore fixed
 * here and no request header can mint a fresh bucket. Refusals keep the OAuth
 * error form (`error` as a string) on `/oauth/*` paths.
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
    c.header('ratelimit-policy', `${options.limit};w=${windowSeconds}`);
    if (bucket.count >= options.limit) {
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

/**
 * Wide per-address backstop for `/auth/register/*` (both calls of one ceremony count).
 * The old 3/hour bucket was exhausted by a single registration (options + verify) plus
 * one retry, and behind the load balancer's SNAT address (utils/client-ip) it blocked
 * everybody. 300/hour stops a no-proof flood from one address while a shared address
 * still admits many distinct people; the tight budget lives per verified address below.
 */
export const REGISTER_IP_LIMIT_PER_HOUR = 300;
export const createRegisterIpRateLimiter = (options: {
  limit?: number; windowMs?: number; disabled?: () => boolean; now?: () => number;
  keyGenerator?: (c: Context) => string;
} = {}): MiddlewareHandler => {
  const limit = options.limit ?? REGISTER_IP_LIMIT_PER_HOUR;
  const windowMs = options.windowMs ?? 60 * 60 * 1000;
  const counter = createFixedWindowCounter(windowMs, options.now);
  const keyGenerator = options.keyGenerator ?? ((c: Context) => resolveClientIp(c));
  return async (c, next) => {
    if (options.disabled?.()) return next();
    const hit = counter(keyGenerator(c), limit);
    if (!hit.allowed) {
      return c.json(registerRateLimitedBody(hit.retryAfterSeconds), 429, {
        'Retry-After': String(registerRateLimitedBody(hit.retryAfterSeconds).error.retryAfterSeconds),
      });
    }
    return next();
  };
};
export const authRegisterRateLimiter: MiddlewareHandler = createRegisterIpRateLimiter();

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

export const magicLinkRateLimiter = rateLimiter({
  windowMs: 15 * 60 * 1000, // 15 minutes
  limit: 3,
  standardHeaders: 'draft-7',
  keyGenerator: ipKey,
});

export const oauthTokenRateLimiter = rateLimiter({
  windowMs: 60 * 1000, // 1 minute
  limit: 20,
  standardHeaders: 'draft-7',
  keyGenerator: (c) => `${c.req.query('client_id') || 'unknown-client'}:${resolveClientIp(c as never)}`,
});

export const oauthIntrospectRateLimiter = rateLimiter({
  windowMs: 60 * 1000, // 1 minute
  limit: 60,
  standardHeaders: 'draft-7',
  keyGenerator: (c) => `${c.req.query('client_id') || 'unknown-client'}:${resolveClientIp(c as never)}`,
});

/**
 * Register the auth limiters on an app that mounts a router from `createAuthRouter` under `/api/v1/auth`.
 * Order matters: most specific route first, the catch-all last.
 * No-op when `DISABLE_RATE_LIMIT` is set (test environments).
 */
export const applyAuthRateLimiters = (app: Hono): void => {
  if (env.DISABLE_RATE_LIMIT) return;

  app.use('/api/v1/oauth/token', oauthTokenRateLimiter);
  app.use('/api/v1/oauth/introspect', oauthIntrospectRateLimiter);
  // Keep the product OAuth catch-all disjoint from endpoint-specific budgets.
  app.use('/api/v1/oauth/*', (c, next) => {
    if (c.req.path === '/api/v1/oauth/token' || c.req.path === '/api/v1/oauth/introspect') {
      return next();
    }
    return authRateLimiter(c, next);
  });
  // The exact S2S POST applies its own client budget after token and MAC verification.
  app.use('/api/v1/auth/session*', (c, next) => c.req.method === 'POST' && c.req.path === revocationPath
    ? next() : authSessionRateLimiter(c, next));
  app.use('/api/v1/auth/login/*', authLoginRateLimiter);
  app.use('/api/v1/auth/register/*', authRegisterRateLimiter);
  app.use('/api/v1/auth/magic-link/*', magicLinkRateLimiter);
  app.use('/api/v1/auth/oauth/token', oauthTokenRateLimiter);
  app.use('/api/v1/auth/oauth/introspect', oauthIntrospectRateLimiter);
  // Device-code enrollment is polled at `interval` (default 5s) while pending, so it
  // needs the permissive limiter; per-code throttling/single-use/expiry is enforced
  // in the device-code store.
  app.use('/api/v1/auth/device/*', authSessionRateLimiter);
  // General identity routes last; their baseline overlap with dedicated auth limiters is unchanged.
  app.use('/api/v1/auth/*', (c, next) => c.req.method === 'POST' && c.req.path === revocationPath
    ? next() : authRateLimiter(c, next));
};
