import type { RemoteAuthorityBinding } from '../config/startup.ts';
import type { AuditSinkPort } from '../ports/remote.ts';

type Check = () => boolean | Promise<boolean>;

export interface RemoteHealthChecks {
  authority: {
    bindingCompatible(binding: RemoteAuthorityBinding): boolean | Promise<boolean>;
    isReady: Check;
  };
  database: { schemaCompatible: Check; isReady: Check };
  audit: Pick<AuditSinkPort<unknown>, 'isReady'>;
  broker: { isAccepting: Check; isSuperseded?: Check; isControlReady?: Check };
}

/**
 * Control-plane health reported on `:9090` `/healthz/control` (§3.5 D6). Always
 * `200`: it is a diagnostic, and a single replica must stay in the Service.
 */
export interface ControlPlaneStatus {
  readonly pg: boolean;
  readonly audit: boolean;
  /** r4 §3.5 D6: qualification of the suspend-aware clock. */
  readonly clockQualified: boolean;
  /** Milliseconds since confirmation, or `null` when never confirmed (never `Infinity`). */
  readonly brokerGenerationConfirmedAgeMs: number | null;
  /** r4 §3.5 D6: all generation values are decimal strings, `null` when unclaimed. */
  readonly brokerGeneration: string | null;
  readonly stateGeneration: string | null;
  readonly fencedThroughGeneration: string | null;
  /** r4: `true` while the predecessor barrier has not completed. */
  readonly brokerFencePending: boolean;
  readonly latches: readonly string[];
  readonly pendingRestrictive: boolean;
  readonly runState: string;
  readonly superseded: boolean;
}

export class RemoteMutationUnavailable extends Error {
  constructor() {
    super('Remote mutations are unavailable');
    this.name = 'RemoteMutationUnavailable';
  }
}

async function allHealthy(...checks: Check[]): Promise<boolean> {
  try {
    const results = await Promise.all(checks.map(async (check) => check()));
    return results.every((result) => result === true);
  } catch {
    return false;
  }
}

export function createRemoteHealth(
  binding: RemoteAuthorityBinding,
  checks: RemoteHealthChecks,
  controlStatus?: () => ControlPlaneStatus | Promise<ControlPlaneStatus>,
) {
  function startupReady() {
    return allHealthy(
      () => checks.authority.bindingCompatible(binding),
      () => checks.database.schemaCompatible(),
      () => checks.authority.isReady(),
      () => checks.audit.isReady(),
    );
  }

  /**
   * Serving readiness (R3-X1): the HTTP listener is up, the configuration is
   * valid (real auth/step-up backends, compatible authority binding) and the
   * broker is accepting and not superseded. It never turns 503 on database
   * failure, audit failure or a set latch — that would remove the only pod
   * from the Service and make `POST /api/v1/kill` and the recovery endpoints
   * unreachable exactly when they are needed; `/healthz/control` reports those.
   */
  function servingReady() {
    return allHealthy(
      () => checks.authority.bindingCompatible(binding),
      () => checks.authority.isReady(),
      () => checks.broker.isAccepting(),
      () => (checks.broker.isSuperseded === undefined ? true : !checks.broker.isSuperseded()),
    );
  }

  /** Control-plane health: what the §4.3.7 predicates actually enforce on. */
  function controlHealthy() {
    return allHealthy(startupReady, () => checks.database.isReady(), () => checks.broker.isAccepting());
  }

  return {
    schemaCompatible: () => checks.database.schemaCompatible(),
    async probe(request: Request): Promise<Response | undefined> {
      if (request.method !== 'GET') return undefined;
      const pathname = new URL(request.url).pathname;
      if (pathname === '/healthz/control') {
        // Diagnostic endpoint: always 200, reports the control plane as it is.
        const status = controlStatus === undefined ? undefined : await controlStatus();
        return new Response(JSON.stringify(status ?? {}), {
          status: 200,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          },
        });
      }
      let healthy: boolean;
      switch (pathname) {
        case '/livez':
          healthy = true;
          break;
        case '/startupz':
          // A failed journal or database must never restart the only
          // listener that can receive a stop. Data still needs both.
          healthy = await allHealthy(() => checks.authority.bindingCompatible(binding), checks.authority.isReady);
          break;
        case '/readyz':
          healthy = await servingReady();
          break;
        case '/readyz/control':
          // Alert on a fenced data plane without routing the single pod out
          // of the Service that also carries owner recovery.
          healthy = await allHealthy(servingReady, checks.broker.isControlReady ?? (() => false));
          break;
        default:
          return undefined;
      }
      return new Response(null, { status: healthy ? 200 : 503, headers: { 'Cache-Control': 'no-store' } });
    },

    async runMutation<T>(operation: () => T | Promise<T>): Promise<T> {
      if (!(await controlHealthy())) throw new RemoteMutationUnavailable();
      return operation();
    },
  };
}
