import {
  activateSessionCutover,
  createSessionNamespaceModule,
  sessionTurnPaths,
  type ClusterMeshHonoNamespaceModule,
  type NamespaceCutoverKey,
  type SessionPathProjection,
  type SessionTurnRoutePorts,
} from '@sentropic/cluster-mesh';
import { clusterMeshAdapter } from '../../services/cluster-mesh-adapter';
// Type-only: the product composition root supplies the ports, so importing this module never pulls
// the product chat/LLM service graph into the auth-idp bundle.
import type { SessionTurnMountPorts } from '../../services/chat/session-turn-wiring';
import { sessionDeviceHandlers } from './session-device';
import { sessionLifecycleHandlers } from './session-lifecycle';

const AUTHOR = 'cluster-mesh-session-module';

export const SESSION_PATHS = [
  '/session',
  '/session/refresh',
  '/session/extension-token',
  '/session/all',
  '/session/list',
  '/device/code',
  '/device/poll',
  '/device/approve',
  '/session/control/drive',
  '/session/control/wake',
  '/session/control/relaunch',
  ...Object.values(sessionTurnPaths),
  // The pilot lease is not part of the frozen v1.1 contract; its path is pinned on both sides by
  // `session-turn-stream.spec.ts` (mounted) and the api lease suite (mounted at this path).
  '/session/turn/v1/lease',
  '/session/turn/v1/sessions',
] as const;

const createAuthorPort = (key: NamespaceCutoverKey) => {
  const control = clusterMeshAdapter.sessionControl;
  if (!control) throw new Error('cluster mesh session control is not configured');
  let activation: Promise<unknown> | undefined;
  return {
    async ensureAuthor() {
      try {
        let record = await control.cutovers.find(key);
        if (!record || record.status === 'shadow') {
          activation ??= activateSessionCutover({
            store: control.cutovers,
            key,
            generationId: control.runtime.generation.generationId,
            previousGenerationId: `legacy-auth-session-${key.compositionRoot}`,
            author: AUTHOR,
            strategy: 'parity-suite',
            suiteRefs: [
              'api/tests/api/auth/session.test.ts',
              'api/tests/api/auth-device-code.spec.ts',
              'api/tests/unit/device-route.test.ts',
            ],
            intentValidationRef: 'packages/cluster-mesh/tests/session-router.spec.ts',
          }).finally(() => { activation = undefined; });
          await activation;
          record = await control.cutovers.find(key);
        }
        const ok = record?.status === 'active'
          && record.activeAuthor === AUTHOR
          && record.selectedGenerationId === control.runtime.generation.generationId;
        return ok ? { ok: true } : { ok: false, reason: 'wrong_author' as const };
      } catch {
        return { ok: false, reason: 'cutover_unavailable' as const };
      }
    },
  };
};

const createModule = (
  compositionRoot: NamespaceCutoverKey['compositionRoot'],
  projection: SessionPathProjection,
  turns?: SessionTurnMountPorts | null,
): ClusterMeshHonoNamespaceModule => {
  const control = clusterMeshAdapter.sessionControl;
  if (!control) throw new Error('cluster mesh session control is not configured');
  return createSessionNamespaceModule({
    handlers: sessionLifecycleHandlers,
    devices: sessionDeviceHandlers,
    projection,
    // `product` serves the turn namespace (authority and provisioning are wired; a run operation
    // without an execution host keeps the frozen `503`); `auth-idp` does not mount it at all (`404`).
    turns: turns as SessionTurnRoutePorts | null | undefined,
    control: {
      runtime: control.runtime,
      store: control.store,
      targets: control.targets,
      instructions: {
        // BR-CUS-EX1 source gap: control stays fail-closed until a production resolver exists.
        resolve: async () => null,
      },
      author: createAuthorPort({ compositionRoot, namespace: '/session' }),
    },
  });
};

export const createProductSessionModule = (
  turns: SessionTurnMountPorts | null,
): ClusterMeshHonoNamespaceModule => createModule('product', {
  session: '/session', device: '/device', control: '/session/control',
}, turns);

export const createIdpSessionModule = (): ClusterMeshHonoNamespaceModule =>
  createModule('auth-idp', {
    session: '/session', device: '/device', control: '/session/control',
  });
