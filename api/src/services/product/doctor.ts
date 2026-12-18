import { currentFreshness, freshnessUnsupported, type LiveFreshnessV1,
  type LiveFreshnessDegradedReason } from './freshness';
import { productResponse, type ProductResponse } from './envelope';

export const PRODUCT_DOCTOR_APPS = ['git', 'memory', 'remote', 'pages', 'mcp', 'auth'] as const;
export type ProductDoctorApp = (typeof PRODUCT_DOCTOR_APPS)[number];
export type ProductDoctorStatus = 'ok' | 'degraded' | 'unsupported';

export interface ProductDoctorCheck {
  readonly app: ProductDoctorApp;
  readonly status: ProductDoctorStatus;
  readonly code: string;
  readonly reason: string | null;
  readonly remediation: string | null;
  readonly freshness: LiveFreshnessV1 | null;
}

export interface ProductDoctorIdentity {
  readonly sub: string;
  readonly tid: string;
  readonly clientId: string;
  readonly scopes: readonly string[];
  readonly workspaceId: string | null;
  readonly workspaceRole: 'viewer' | 'commenter' | 'editor' | 'admin' | null;
}

export interface ProductDoctorServer {
  readonly apiVersion: string;
  readonly clusterId: string | null;
  readonly runtimeGenerationId: string;
  readonly modules: readonly { readonly namespace: string; readonly enabled: boolean }[];
}

export interface ProductBackendState {
  readonly status: ProductDoctorStatus;
  readonly code: string;
  readonly reason?: string | null;
  readonly remediation?: string | null;
  readonly freshness?: LiveFreshnessV1 | null;
}

export interface ProductDoctorInput {
  readonly identity: ProductDoctorIdentity;
  readonly server: ProductDoctorServer;
  readonly backends: Readonly<Record<ProductDoctorApp, ProductBackendState>>;
  readonly freshness: LiveFreshnessV1;
  readonly now?: Date;
}

export const unsupportedBackend = (
  code: string,
  remediation: string,
  degradedReason?: LiveFreshnessDegradedReason,
): ProductBackendState => ({
  status: 'unsupported',
  code,
  reason: degradedReason ?? code,
  remediation,
  freshness: degradedReason ? freshnessUnsupported(degradedReason) : null,
});

/** Pure env projection: the doctor reports the deployment, not a caller claim. */
export const productBackendStates = (
  env: Record<string, string | undefined>,
): Readonly<Record<ProductDoctorApp, ProductBackendState>> => {
  const on = (flag: string): boolean => env[flag] === '1' || env[flag] === 'true';
  // Flags alone cannot establish availability before the backing ports are wired.
  return {
    git: env.LIVE_GIT_ENABLED === '1'
      ? unsupportedBackend('gl6_storage_pending', 'Check indexing with stp doctor.', 'gl6_storage_pending')
      : unsupportedBackend('live_git_storage_disabled', 'Enable Git Live after storage is configured.',
        'capability_disabled'),
    memory: unsupportedBackend('memory_backend_unbacked', 'Configure the memory kernel.', 'backend_unbacked'),
    remote: unsupportedBackend('remote_source_unavailable', 'Check remote enrollment.', 'remote_source_unavailable'),
    pages: unsupportedBackend('pages_not_wired', 'Check Pages availability with stp doctor.', 'capability_disabled'),
    mcp: on('MCP_RESOURCE_SERVER_ENABLED')
      ? { status: 'ok', code: 'mcp_enabled', reason: null, remediation: null, freshness: currentFreshness() }
      : unsupportedBackend('mcp_resource_server_disabled', 'set MCP_RESOURCE_SERVER_ENABLED=1',
        'capability_disabled'),
    auth: { status: 'ok', code: 'authenticated', reason: null, remediation: null, freshness: currentFreshness() },
  };
};

export const buildProductDoctor = (input: ProductDoctorInput): ProductResponse => {
  const checks: ProductDoctorCheck[] = PRODUCT_DOCTOR_APPS.map((app) => {
    const state = input.backends[app];
    return {
      app,
      status: state.status,
      code: state.code,
      reason: state.reason ?? null,
      remediation: state.remediation ?? null,
      freshness: state.freshness ?? null,
    };
  });
  const status = checks.every(check => check.status === 'ok') ? 'ok' : 'degraded';
  return productResponse(200, {
    status,
    identity: input.identity,
    server: input.server,
    checks,
    freshness: input.freshness,
  }, { now: input.now });
};
