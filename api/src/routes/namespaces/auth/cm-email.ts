import { createAuthEmailRouteHandlers, type AuthHonoRouteHandlers } from '@sentropic/auth-hono';
import { Hono } from 'hono';
import { refuseCmRateLimited, runCmAuthHttp } from './cm-http';
import { enforceCmMailQuota } from '../../../services/identity/cm-mail-quota';
import type { CmIdentityTransaction } from '../../../services/identity/cm-transaction';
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

/** Requests already counted for the day; an entry goes away with its request. */
const countedRequests = new WeakSet<Request>();

/**
 * Admit one mail request (code or link): quota D first, then the daily count of the
 * mailbox behind every `+tag` form. A request that quota D refuses is not counted.
 * Runs inside the transaction, so the request marks what is already counted: a repeated
 * transaction does not count again.
 */
export const admitCmMail = async (
  request: Request, tx: CmIdentityTransaction, email: string, nowMs: number,
): Promise<void> => {
  await enforceCmMailQuota(tx, email, nowMs, refuseCmRateLimited);
  if (countedRequests.has(request)) return;
  const hit = mailRequestLimiter.consume(mailboxCountKey(email));
  if (!hit.allowed) {
    logRequestRefusal(hit);
    refuseCmRateLimited(hit.retryAfterSeconds);
  }
  countedRequests.add(request);
};

export const cmEmailHandlers: AuthHonoRouteHandlers = {
  requestEmailCode: c => runCmAuthHttp(c, 'email_code_issue', (binding, tx) =>
    new Hono().all('*', createAuthEmailRouteHandlers({ service: {
      // Counted under the mailbox lock, before the service sends.
      requestEmailCode: async input => {
        await admitCmMail(c.req.raw, tx, input.email, binding.ports.clock.now().getTime());
        return binding.emailVerification.requestEmailCode(input);
      },
      verifyEmailCode: input => binding.emailVerification.verifyEmailCode(input),
    } }).requestEmailCode!)),
  verifyEmailCode: c => runCmAuthHttp(c, 'email_code', binding =>
    new Hono().all('*', createAuthEmailRouteHandlers({ service: binding.emailVerification }).verifyEmailCode!),
  undefined, { admit: body => admitEmailCodeAnswer(body) }),
};
