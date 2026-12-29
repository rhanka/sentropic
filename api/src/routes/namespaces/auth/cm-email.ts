import { createAuthEmailRouteHandlers, type AuthHonoRouteHandlers } from '@sentropic/auth-hono';
import { Hono } from 'hono';
import { refuseCmRateLimited, runCmAuthHttp } from './cm-http';
import { enforceCmMailQuota } from '../../../services/identity/cm-mail-quota';
import {
  createRefusalLogger, emailCodeAnswerLimiter, mailboxCountKey, mailRequestLimiter,
  type EmailCodeAnswerLimiter,
} from '../../../middleware/auth-rate-limiters';

const logAnswerRefusal = createRefusalLogger('cm_email_code_answers', 'CM email code answer refusal');
const logRequestRefusal = createRefusalLogger('cm_mail_requests', 'CM mail request refusal');

const bodyEmail = (body: ArrayBuffer | undefined): string | undefined => {
  try {
    const { email } = JSON.parse(new TextDecoder().decode(body)) as { email?: unknown };
    return typeof email === 'string' && email.trim() ? email : undefined;
  } catch { return undefined; }
};

/**
 * Count one code answer (right or wrong) before the transaction opens: a wrong
 * answer rolls its transaction back, and a serialization retry must not count
 * twice. Unparseable bodies are left to the handler's own validation.
 */
export const admitEmailCodeAnswer = (
  body: ArrayBuffer | undefined,
  limiter: EmailCodeAnswerLimiter = emailCodeAnswerLimiter,
): void => {
  const email = bodyEmail(body);
  if (email === undefined) return;
  const hit = limiter.consume(email);
  if (hit.allowed) return;
  logAnswerRefusal(hit);
  refuseCmRateLimited(hit.retryAfterSeconds);
};

/** Count one mail request (code or link) for the mailbox behind every `+tag` form. */
export const admitMailRequest = (body: ArrayBuffer | undefined): void => {
  const email = bodyEmail(body);
  if (email === undefined) return;
  const hit = mailRequestLimiter.consume(mailboxCountKey(email));
  if (hit.allowed) return;
  logRequestRefusal(hit);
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
    } }).requestEmailCode!), undefined, { admit: admitMailRequest }),
  verifyEmailCode: c => runCmAuthHttp(c, 'email_code', binding =>
    new Hono().all('*', createAuthEmailRouteHandlers({ service: binding.emailVerification }).verifyEmailCode!),
  undefined, { admit: body => admitEmailCodeAnswer(body) }),
};
