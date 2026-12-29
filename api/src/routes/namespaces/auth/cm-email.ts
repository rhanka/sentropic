import { createAuthEmailRouteHandlers, type AuthHonoRouteHandlers } from '@sentropic/auth-hono';
import { Hono } from 'hono';
import { refuseCmRateLimited, runCmAuthHttp } from './cm-http';
import { enforceCmMailQuota } from '../../../services/identity/cm-mail-quota';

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
    new Hono().all('*', createAuthEmailRouteHandlers({ service: binding.emailVerification }).verifyEmailCode!)),
};
