import type { ClusterMeshHonoNamespaceModule } from '@sentropic/cluster-mesh';
import { remoteMounts } from '../ports/remote.ts';
import { abandonOnAbort, admitInvocation, assertUnambiguousClaims, AuthorityRefusalError, createRemoteMeshRouterFromHandler, invocationFrom, type RemoteRequestHandler, type RemoteSharedAuthority, type UnverifiedRefusalPort } from './mesh.ts';
import type { RemoteMeshUpgradeRequest, RemoteMeshUpgradeSocket, RemoteMeshUpgradeSurface } from './mesh-upgrade.ts';

/**
 * The remote feature's namespace module: the single `/apps` namespace the
 * mutualized Cluster Mesh instance carries next to Pages, mounted at the root
 * of the Remote public origin (`/apps` -> `/`), exactly the mount map
 * `composeRemoteRoot` validates. The upgrade surface carries `/ws/v1` and
 * `/trunk/v1` through the mesh's `upgrade` seam.
 */
export type RemoteFeatureInput = Parameters<ClusterMeshHonoNamespaceModule['createRouter']>[0];

export type RemoteFeatureAuthorityInput = RemoteFeatureInput & {
  readonly generationId?: string;
};

export type RemoteFeatureModule = ClusterMeshHonoNamespaceModule & {
  readonly createUpgrade?: (input: RemoteFeatureAuthorityInput) => RemoteMeshUpgradeSurface | undefined;
};

export interface RemoteFeatureOptions {
  readonly active?: () => boolean;
  readonly beginRequest?: (request: Parameters<RemoteRequestHandler>[0]) => (() => void) | undefined;
  readonly drain?: AbortSignal;
  readonly enabled: boolean;
  // Runtime generation that owns this feature module when the mesh host
  // does not forward `generationId` in `createRouter`/`createUpgrade`.
  readonly generationId?: string;
  // Public path prefixes this namespace owns on the shared instance, on top of
  // the ones the relocated root always declares (site login and both upgrade
  // paths). `/` is the one exception: it owns the exact root only. Anything
  // else belongs to the neighbouring namespaces.
  readonly claims?: readonly string[];
  // Builds the native remote handler on first plugin routing only: disabled
  // preparation and disabled routing never invoke it. The mesh hands it the
  // instance's shared account ports, which the router enforces.
  readonly createHandler: (authority: RemoteFeatureInput) => RemoteRequestHandler;
  // Builds the websocket/trunk surface on first bridge resolution only.
  readonly createUpgrade?: (authority: RemoteFeatureInput) => RemoteMeshUpgradeSurface | undefined;
  // Records unverified invocation refusals without promoting caller claims.
  readonly unverifiedRefusals?: UnverifiedRefusalPort;
  // Bounds the admissions whose authority work has not settled, and the time a
  // socket waits for one.
  readonly maxPendingUpgradeAdmissions?: number;
  readonly upgradeAdmissionTimeoutMs?: number;
}

const defaultMaxPendingUpgradeAdmissions = 64;
const defaultUpgradeAdmissionTimeoutMs = 5_000;

// The paths the relocated Remote root answers by itself, taken from the same
// mount map the rest of the composition uses.
const rootClaims = [remoteMounts.siteLogin.path, '/ws/v1', remoteMounts.trunk] as const;

/**
 * What the dedicated Remote origin serves on top of the root-declared paths:
 * the UI at the exact root, its assets and the control routes. A host that
 * mounts Remote on its own origin passes it as `claims`. The exact root is one
 * path, not a prefix: `/index.html` or any other path stays unclaimed.
 */
export const dedicatedOriginClaims = ['/', '/assets', '/api/v1', '/enrolment/approve', '/enrolment/v1/ceremony',
  '/enrolment/v1/status', '/enrolment/v1/refresh', '/enrolment/v1/profile'] as const;

function refuseUpgrade(socket: RemoteMeshUpgradeSocket, status: 403 | 503): void {
  const raw = socket.socket;
  if (raw.destroyed) return;
  const line = status === 503 ? '503 Service Unavailable' : '403 Forbidden';
  raw.end(`HTTP/1.1 ${line}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

// Upgrade admission is the same shared-authority gate as HTTP (B5, round 2)
// with bounded pre-auth admission reservation and timeout before awaiting the
// authority (N5, round 3): invalid protocol/origin requests are rejected at
// preflight without reaching the authority, concurrent pending verifications
// are capped, and no handshake, browser admission or trunk dial happens before
// verification and receipt persistence succeed. A timeout, a drain of the
// owning generation and a departed client all cancel the pending admission.
function withAuthorityAdmission(
  surface: RemoteMeshUpgradeSurface,
  authority: RemoteSharedAuthority,
  { drain, active }: RemoteFeatureOptions,
  limits: { readonly maxPendingAdmissions: number; readonly admissionTimeoutMs: number },
): RemoteMeshUpgradeSurface {
  let unsettledAdmissions = 0;
  return {
    paths: surface.paths,
    ...(surface.preflight ? { preflight: surface.preflight.bind(surface) } : {}),
    async handle(request: RemoteMeshUpgradeRequest, socket: RemoteMeshUpgradeSocket) {
      const raw = socket.socket;
      if (raw.destroyed) return;
      if (drain?.aborted || active?.() === false) return refuseUpgrade(socket, 503);
      if (surface.preflight && !surface.preflight(request, socket)) return;
      if (unsettledAdmissions >= limits.maxPendingAdmissions) {
        refuseUpgrade(socket, 503);
        return;
      }
      const invocation = invocationFrom(request.method, request.route, (name) => {
        const value = request.headers[name] ?? request.headers[name.toLowerCase()];
        return Array.isArray(value) ? value[0] : value;
      }, authority.generationId);
      const abort = new AbortController();
      const cancel = () => { abort.abort(); };
      const cancellation = {
        get aborted() { return abort.signal.aborted || socket.signal?.aborted === true || socket.accepting?.() === false; },
      };
      const timer = setTimeout(cancel, limits.admissionTimeoutMs);
      raw.once('close', cancel);
      drain?.addEventListener('abort', cancel, { once: true });
      socket.signal?.addEventListener('abort', cancel, { once: true });
      // The reservation is held until the authority work settles, not until the
      // socket is answered: the ports take no cancellation, so a stalled
      // authority keeps at most `maxPendingAdmissions` operations outstanding
      // however many clients time out. An append already entered is never
      // recalled either (R4-2, round 4): a slow receipts port can still write an
      // `accepted` receipt for an upgrade refused here. Nothing is served.
      unsettledAdmissions += 1;
      const admission = admitInvocation(authority, invocation, cancellation)
        .finally(() => { unsettledAdmissions -= 1; });
      try {
        await abandonOnAbort(admission, abort.signal);
      } catch (error) {
        if (!(error instanceof AuthorityRefusalError)) throw error;
        refuseUpgrade(socket, error.status);
        return;
      } finally {
        clearTimeout(timer);
        raw.off('close', cancel);
        drain?.removeEventListener('abort', cancel);
        socket.signal?.removeEventListener('abort', cancel);
      }
      if (raw.destroyed || cancellation.aborted) {
        refuseUpgrade(socket, 503);
        return;
      }
      return surface.handle(request, socket);
    },
  };
}

export function createRemoteFeatureModule(options: RemoteFeatureOptions): RemoteFeatureModule {
  const namespace = Object.keys(remoteMounts.clusterMesh.mounts)[0] as '/apps';
  if (!options.enabled) {
    return {
      namespace,
      enabled: false,
      createRouter() {
        throw new Error(`Cluster Mesh namespace ${namespace} is disabled`);
      },
    };
  }
  const maxPendingAdmissions = options.maxPendingUpgradeAdmissions ?? defaultMaxPendingUpgradeAdmissions;
  if (!Number.isSafeInteger(maxPendingAdmissions) || maxPendingAdmissions < 1) {
    throw new Error('Remote feature maxPendingUpgradeAdmissions must be a positive integer');
  }
  const admissionTimeoutMs = options.upgradeAdmissionTimeoutMs ?? defaultUpgradeAdmissionTimeoutMs;
  if (!Number.isFinite(admissionTimeoutMs) || admissionTimeoutMs <= 0) {
    throw new Error('Remote feature upgradeAdmissionTimeoutMs must be a positive number');
  }
  let handler: RemoteRequestHandler | undefined;
  let upgrade: RemoteMeshUpgradeSurface | undefined;
  // Single-runtime ownership (N2, round 2/3): bind to an explicit
  // runtime-generation identifier and retain an immutable snapshot of the
  // bound input (never the caller's object reference). Two generations sharing
  // the same port objects are rejected; create one module per runtime.
  let boundAuthority: RemoteSharedAuthority | undefined;
  const bindAuthority = (input: RemoteFeatureAuthorityInput): RemoteSharedAuthority => {
    const generationId = input.generationId ?? options.generationId;
    if (typeof generationId !== 'string' || generationId.trim() === '') {
      throw new Error('Remote feature module requires an explicit runtime generationId');
    }
    if (options.generationId !== undefined && input.generationId !== undefined && input.generationId !== options.generationId) {
      throw new Error('Remote feature module generationId does not match the runtime authority generation');
    }
    if (!boundAuthority) {
      boundAuthority = Object.freeze({
        generationId,
        context: input.context,
        receipts: input.receipts,
        ...(options.unverifiedRefusals ? { unverifiedRefusals: options.unverifiedRefusals } : {}),
      });
      return boundAuthority;
    }
    if (
      boundAuthority.generationId !== generationId
      || boundAuthority.context !== input.context
      || boundAuthority.receipts !== input.receipts
    ) {
      throw new Error('Remote feature module is bound to a single runtime authority: create one module per Cluster Mesh runtime generation');
    }
    return boundAuthority;
  };
  // Ownership is validated at preparation: an unrestricted or overlapping
  // claim fails before the mesh ever mounts the namespace (B4, round 2).
  const claims = assertUnambiguousClaims([...rootClaims, ...(options.claims ?? [])]);
  return {
    namespace,
    enabled: true,
    createRouter: (input) => {
      // The ports pass through under the mesh's own typed contract: the
      // compiler proves the published module input is the shared authority
      // this router enforces (B5, round 2 — no cast).
      const authority = bindAuthority(input);
      handler ??= options.createHandler(input);
      return createRemoteMeshRouterFromHandler(handler, claims, authority, options.drain, options.active, options.beginRequest);
    },
    createUpgrade: options.createUpgrade
      ? (input) => {
        const authority = bindAuthority(input);
        if (!upgrade) {
          const surface = options.createUpgrade?.(input);
          upgrade = surface ? withAuthorityAdmission(surface, authority, options, { maxPendingAdmissions, admissionTimeoutMs }) : undefined;
        }
        return upgrade;
      }
      : undefined,
  };
}
