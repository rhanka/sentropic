import {
  createAuthRouter,
  type AuthHonoRouteHandlers,
} from '@sentropic/auth-hono';
import type { ClusterMeshHonoNamespaceModule } from '@sentropic/cluster-mesh';
import { Hono } from 'hono';

import { env } from '../../config/env';
import { requireCmAccountAuth } from '../../services/identity/cm-self-deletion';
import { clusterMeshAdapter } from '../../services/cluster-mesh-adapter';
import { getSentropicOAuthPorts } from '../auth/oauth';
import { applyAuthAuthorFence, type AuthCompositionRoot } from './auth-cutover';
import { accountRouter } from './auth/cm-auth-hono';
import { cmRegisterHandlers as registerHandlers } from './auth/cm-registration';
import { cmLoginHandlers as loginHandlers } from './auth/cm-authentication';
import { cmCredentialHandlers as credentialHandlers } from './auth/cm-credentials';
import { cmEmailHandlers as emailHandlers } from './auth/cm-email';
import { createFederationRouter } from './auth/federation';
import { createCmMagicLinkHandlers } from './auth/cm-magic-link';


export interface AuthPathProjection {
  readonly accountPath: string;
  readonly authPath: string;
  readonly oauthAuthorizePath: string;
}

export interface CreateAuthNamespaceModuleOptions {
  readonly compositionRoot: AuthCompositionRoot;
  readonly projection: AuthPathProjection;
  /** 'disabled' refuses both registration ceremonies (default 'enabled'). */
  readonly passkeyRegistration?: 'enabled' | 'disabled';
}

const PASSKEY_REGISTRATION_PATHS = ['/register/options', '/register/verify'] as const;

// A tier whose IdP shares the parent RP ID with prod must not enrol: the authenticator could
// replace the user's prod passkey (same RP ID and user handle). Credentials arrive by sync only.
const refusePasskeyRegistration = () => Response.json({ error: { code: 'passkey_registration_disabled',
  message: 'Passkey registration is disabled on this identity provider.' } }, { status: 403 });

const AUTH_RELATIVE_PATHS = [
  '/health',
  '/email/verify-request',
  '/email/verify-code',
  '/magic-link/request',
  '/magic-link/verify',
  '/register/options',
  '/register/verify',
  '/login/options',
  '/login/verify',
  '/credentials',
  '/credentials/:id',
  '/federation/providers',
  '/federation/:provider/start',
  '/federation/:provider/callback',
  '/federation/:provider/link/start',
  '/federation/:provider/link/callback',
  '/federation/challenge/complete',
] as const;

const buildIdentityHandlers = (oauthAuthorizePath: string): AuthHonoRouteHandlers => ({
  ...emailHandlers,
  ...createCmMagicLinkHandlers(oauthAuthorizePath),
  ...registerHandlers,
  ...loginHandlers,
  ...credentialHandlers,
});

const joinPath = (prefix: string, path: string): string =>
  `${prefix.replace(/\/$/, '')}${path}`;

export const createAuthNamespaceModule = (
  options: CreateAuthNamespaceModuleOptions,
): ClusterMeshHonoNamespaceModule => ({
  namespace: '/auth',
  enabled: true,
  createRouter() {
    const router = new Hono();
    const { accountPath, authPath, oauthAuthorizePath } = options.projection;
    const authPaths = AUTH_RELATIVE_PATHS.map((path) => joinPath(authPath, path));
    const accountPaths = [accountPath, joinPath(accountPath, '/deactivate')];

    if (options.passkeyRegistration === 'disabled') {
      // Refused before the author fence, so a refused ceremony writes no cutover state.
      for (const path of PASSKEY_REGISTRATION_PATHS) router.post(joinPath(authPath, path), refusePasskeyRegistration);
    }
    // Only enumerated identity routes are fenced. `/oauth` and `/session` are never prefix-caught.
    applyAuthAuthorFence(router, options.compositionRoot, [...authPaths, ...accountPaths]);
    for (const path of accountPaths) router.use(path, requireCmAccountAuth);

    router.route('/', createAuthRouter({
      excludeRoutes: ['refreshSession', 'logout'],
      handlers: buildIdentityHandlers(oauthAuthorizePath),
      ports: getSentropicOAuthPorts(),
      routePrefix: authPath,
      serviceName: 'auth',
    }));
    router.route(joinPath(authPath, '/federation'), createFederationRouter(oauthAuthorizePath));
    router.route(accountPath, accountRouter);
    return router;
  },
});

const runtime = clusterMeshAdapter.sessionControl!.runtime;

export const productAuthPlugin = () => ({
  module: createAuthNamespaceModule({
    compositionRoot: 'product',
    passkeyRegistration: env.WEBAUTHN_REGISTRATION ?? 'enabled',
    projection: {
      accountPath: '/me',
      authPath: '/auth',
      oauthAuthorizePath: '/api/v1/oauth/authorize',
    },
  }),
  mount: '/' as const,
  runtime,
});

export const idpAuthPlugin = () => ({
  module: createAuthNamespaceModule({
    compositionRoot: 'auth-idp',
    passkeyRegistration: env.WEBAUTHN_REGISTRATION ?? 'enabled',
    projection: {
      accountPath: '/me',
      authPath: '',
      oauthAuthorizePath: '/api/v1/auth/oauth/authorize',
    },
  }),
  mount: '/' as const,
  runtime,
});
