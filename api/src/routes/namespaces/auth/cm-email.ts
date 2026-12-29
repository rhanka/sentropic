import { createAuthEmailRouteHandlers, type AuthHonoRouteHandlers } from '@sentropic/auth-hono';
import { Hono } from 'hono';
import { logger } from '../../../logger';
import { refuseCmRateLimited, runCmAuthHttp } from './cm-http';
import { enforceCmMailQuota } from '../../../services/identity/cm-mail-quota';
import {
  emailCodeAnswerLimiter, type EmailCodeAnswerLimiter,
} from '../../../middleware/auth-rate-limiters';

const warnedAnswerWindows = new Set<string>();

/**
 * Count one code answer (right or wrong) before the transaction opens: a wrong
 * answer rolls its transaction back, and a serialization retry must not count
 * twice. Unparseable bodies are left to the handler's own validation.
 */
export const admitEmailCodeAnswer = (
  body: ArrayBuffer | undefined,
  limiter: EmailCodeAnswerLimiter = emailCodeAnswerLimiter,
): void => {
  let email: unknown;
  try {
    email = (JSON.parse(new TextDecoder().decode(body)) as { email?: unknown }).email;
  } catch { return; }
  if (typeof email !== 'string' || !email.trim()) return;
  const hit = limiter.consume(email);
  if (hit.allowed) return;
  const nowSeconds = Math.floor(Date.now() / 1000);
  const windowEnd = String(nowSeconds + hit.retryAfterSeconds);
  if (!warnedAnswerWindows.has(windowEnd)) {
    warnedAnswerWindows.add(windowEnd);
    for (const seen of warnedAnswerWindows) {
      if (Number(seen) < nowSeconds) warnedAnswerWindows.delete(seen);
    }
    logger.warn({ limiter: 'cm_email_code_answers', retryAfterSeconds: hit.retryAfterSeconds },
      'CM email code answer refusal');
  }
  refuseCmRateLimited(hit.retryAfterSeconds);
};

export const cmEmailHandlers: AuthHonoRouteHandlers = {
  requestEmailCode: c => runCmAuthHttp(c, 'email_code_issue', (binding, tx) =>
    new Hono().all('*', createAuthEmailRouteHandlers({ service: {
      // Quota D is counted under the mailbox lock, before the service sends.
      requestEmailCode: async input => {
        await enforceCmMailQuota(tx, input.email, binding.ports.clock.now().getTime(), refuseCmRateLimited);
        return binding.emailVerification.requestEmailCode(input);
      },
      verifyEmailCode: input => binding.emailVerification.verifyEmailCode(input),
    } }).requestEmailCode!)),
  verifyEmailCode: c => runCmAuthHttp(c, 'email_code', binding =>
    new Hono().all('*', createAuthEmailRouteHandlers({ service: binding.emailVerification }).verifyEmailCode!),
  undefined, { admit: body => admitEmailCodeAnswer(body) }),
};
