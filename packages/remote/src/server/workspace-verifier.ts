import type { VerifiedWorkspace, WorkspaceVerifier } from '../broker/broker.ts';

export interface WorkspaceVerifierOptions {
  readonly apiBaseUrl: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly bearerToken?: () => string | undefined;
}

const defaultTimeoutMs = 2_000;

/**
 * HTTP adapter delegating Remote catalogue workspaceId verification to the
 * Sentropic API authority. Never stores or caches workspace membership in
 * Remote's database; fails closed on every error, timeout or mismatched reply.
 */
export function createApiWorkspaceVerifier(options: WorkspaceVerifierOptions): WorkspaceVerifier {
  const base = new URL(options.apiBaseUrl);
  if (base.protocol !== 'https:' && base.protocol !== 'http:') {
    throw new Error('Workspace verifier API URL must use http or https');
  }
  const fetchFn = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const timeoutMs = options.timeoutMs ?? defaultTimeoutMs;

  return async ({ userId, tenantId, workspaceId }): Promise<VerifiedWorkspace | null> => {
    if (!userId || !tenantId || !workspaceId) return null;
    const url = new URL('/api/v1/workspaces/' + encodeURIComponent(workspaceId) + '/remote-verify', base);
    url.searchParams.set('principalId', userId);
    url.searchParams.set('tenantId', tenantId);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    (timer as { unref?: () => void }).unref?.();
    try {
      const token = options.bearerToken?.();
      const response = await fetchFn(url, {
        method: 'GET',
        signal: controller.signal,
        redirect: 'error',
        headers: token ? { authorization: 'Bearer ' + token } : undefined,
      });
      if (!response.ok) return null;
      const body: unknown = await response.json().catch(() => null);
      if (!body || typeof body !== 'object') return null;
      const record = body as Record<string, unknown>;
      if (record.workspaceId !== workspaceId || typeof record.name !== 'string' || !record.name.trim()) {
        return null;
      }
      return { workspaceId, name: record.name };
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };
}
