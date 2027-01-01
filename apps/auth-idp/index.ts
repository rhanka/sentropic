// PLACEHOLDER LOCATION (BR-39m / fork F5) — see idp-app.ts header.
//
// Phase A0 standalone IdP server entry. It serves the composed IdP app
// (`createIdpApp`) on its own port. It REUSES the shared DB and the existing
// api migration ownership: in Phase A0 the IdP runs from the existing api image
// alongside the product API, so schema migrations are already applied by
// `api/src/index.ts`. This entry therefore does NOT run migrations (no new DB,
// no schema change). It writes the configured workstation clients, then boots
// the HTTP listener for the IdP surface.
//
// Reversibility: this file has no schema side effects; deleting it removes
// the standalone listener with the product API untouched.

import { serve } from '@hono/node-server';

import { env } from '../../api/src/config/env';
import { assertDeploymentSecrets } from '../../api/src/config/deployment-secrets';
import { logger } from '../../api/src/logger';
import {
  OAUTH_WORKSTATION_CLIENTS_ENV, startWorkstationClients,
} from '../../api/src/services/auth/oauth-workstation-clients';
import { installGracefulShutdown } from '../../api/src/services/graceful-shutdown';
import { createIdpApp } from './idp-app';

// The IdP exits on SIGTERM instead of holding its pod Terminating for the whole grace period.
// Outside production nothing is drained: a development reload must not wait for open event streams.
const shutdown = installGracefulShutdown({ log: logger, drainMs: env.NODE_ENV === 'production' ? undefined : 0 });

// Fail closed before serving: a deployed IdP never signs or seals with a missing or public key.
try {
  assertDeploymentSecrets();
} catch (error) {
  logger.error({ err: error }, 'Deployment secret check failed at startup');
  process.exit(1);
}

// This is the one place that applies OAUTH_WORKSTATION_CLIENTS_JSON: the standalone sign-in service issues the
// workstation tokens. The product API (api/src/index.ts) never does, or its unset variable would withdraw them.
try {
  await startWorkstationClients(env.OAUTH_WORKSTATION_CLIENTS_JSON, (error) => {
    logger.warn({ err: error }, `${OAUTH_WORKSTATION_CLIENTS_ENV} is not set and the client table could not be read`);
  });
} catch (error) {
  logger.error({ err: error }, `${OAUTH_WORKSTATION_CLIENTS_ENV} could not be applied at startup`);
  process.exit(1);
}

// Dedicated IdP port. Falls back to the product API port only for local
// convenience; in deployment the IdP gets its own port/origin (auth.sent-tech.ca).
const port = Number(process.env.IDP_PORT ?? process.env.API_PORT ?? env.PORT);

const app = createIdpApp();

shutdown.attach(serve({ fetch: app.fetch, port }));
logger.info(`Standalone IdP (PLACEHOLDER auth-idp) listening on http://0.0.0.0:${port}`);
