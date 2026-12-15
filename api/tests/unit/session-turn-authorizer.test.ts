import type { SessionWorkspaceBinding } from '@sentropic/cluster-mesh';
import { generateKeyPair, SignJWT } from 'jose';
import { beforeEach, expect, it, vi } from 'vitest';
import { createSessionTurnAuthorizer, SESSION_TURN_SCOPES } from '../../src/services/chat/session-turn-authorizer';

const ISSUER = 'https://auth.sent-tech.ca';
const RESOURCE = 'https://sentropic.sent-tech.ca/api/v1/auth/session/turn/v1';
const PAGES_RESOURCE = 'https://pages.sent-tech.ca/api/v1/mcp/apps/pages';
const generationId = 'generation-1';
const [sessionId, workspaceId, tenantId, principalId] = ['session-1', 'workspace-1', 'tenant-1', 'actor-1'];
const NOW = Date.parse('2026-12-12T12:00:00.000Z');
const leaseSeconds = 1800;

const keyPair = await generateKeyPair('Ed25519');
const keySource = { resolveKey: async () => keyPair.publicKey };

const binding = (overrides: Partial<SessionWorkspaceBinding> = {}): SessionWorkspaceBinding => ({
  bindingId: 'binding-1', sessionId, workspaceId, tenantId, principalId, status: 'attached', version: 1,
  createdAt: new Date(NOW - 60_000).toISOString(), updatedAt: new Date(NOW - 60_000).toISOString(), ...overrides,
});

const mint = (claims: Record<string, unknown>, audience = RESOURCE) => new SignJWT(claims)
  .setProtectedHeader({ alg: 'EdDSA', kid: 'key-1' })
  .setIssuer(ISSUER).setAudience(audience)
  .setSubject(String(claims.sub)).setJti(`jti-${String(claims.sub)}`)
  // The token lifetime is the IdP's clock, never the lease clock injected below.
  .setIssuedAt().setExpirationTime('15m')
  .sign(keyPair.privateKey);

interface AuditRecord {
  event: string; outcome: 'accepted' | 'refused'; reasonCode?: string; requestId?: string; operation: string;
  principalId?: string; tenantId?: string; workspaceId?: string; sessionId?: string; generationId?: string;
  turnId?: string; tokenJti?: string; latencyMs: number;
}

const turn = (operation = 'submit', overrides: Record<string, unknown> = {}) => ({
  operation, path: `/api/v1/auth/session/turn/v1/${operation}`, turnId: 'turn-1', ...overrides,
});

const authorizeWith = async (options: {
  token: string; operation?: string; turnGenerationId?: string; activeGenerationId?: string;
  membership?: { tenantId: string } | null; session?: SessionWorkspaceBinding | null;
  /** `false` models an approved tenant member with no role on this workspace. */
  workspaceAccess?: boolean;
  /** When the active generation started; the lease authority is fenced against it. */
  generationStartedAt?: string;
  /** `null` omits the override so the deployment resource resolver answers (the production shape). */
  resource?: string | null;
  /** The origin the request is served from; deployment configuration is independent of it. */
  origin?: string;
}) => {
  const records: AuditRecord[] = [];
  const authorizer = createSessionTurnAuthorizer({
    issuer: ISSUER, keySource,
    ...(options.resource === null ? {} : { resource: options.resource ?? RESOURCE }),
    membership: async () => options.membership === undefined ? { tenantId } : options.membership,
    workspaceAccess: async () => options.workspaceAccess ?? true,
    binding: async () => options.session === undefined ? binding() : options.session,
    generation: () => ({ createdAt: options.generationStartedAt ?? new Date(NOW - 120_000).toISOString(),
      generationId: options.activeGenerationId ?? generationId, status: 'active' as const }),
    leaseSeconds, now: () => NOW, audit: record => records.push(record as AuditRecord),
  });
  const request = new Request(`https://${options.origin ?? 'sentropic.sent-tech.ca'}${turn(options.operation ?? 'submit').path}`, {
    method: 'POST', headers: { authorization: `Bearer ${options.token}`, 'x-request-id': 'request-1' },
  });
  const authority = await authorizer.authorize(request, {
    sessionId, workspaceId, turnId: 'turn-1', generationId: options.turnGenerationId ?? generationId,
  });
  return { authority, records };
};

let submitToken: string;
let readToken: string;
beforeEach(async () => {
  submitToken ??= await mint({ sub: principalId, scope: SESSION_TURN_SCOPES.submit, tid: tenantId });
  readToken ??= await mint({ sub: principalId, scope: SESSION_TURN_SCOPES.read, tid: tenantId });
});

it('accepts a submit-scoped turn token and derives the authority from trusted sources', async () => {
  const { authority, records } = await authorizeWith({ token: submitToken });
  expect(authority).toMatchObject({
    tenantId,
    context: { generationId, principal: { principalId }, workspace: { workspaceId } },
    binding: { sessionId, workspaceId, tenantId, principalId, status: 'attached' },
    generation: { generationId, status: 'active' },
    lease: { sessionRef: { sessionId }, generationId, expiresAt: NOW - 60_000 + leaseSeconds * 1000 },
  });
  expect(records).toEqual([{
    event: 'session.turn.authorize', outcome: 'accepted', operation: 'submit', requestId: 'request-1',
    principalId, tenantId, workspaceId, sessionId, generationId, turnId: 'turn-1',
    tokenJti: `jti-${principalId}`, latencyMs: 0,
  }]);
});

it('refuses a token minted for another resource, whatever scope it carries', async () => {
  const pagesToken = await mint({ sub: principalId, scope: SESSION_TURN_SCOPES.submit }, PAGES_RESOURCE);
  const { authority, records } = await authorizeWith({ token: pagesToken });
  expect(authority).toBeNull();
  expect(records).toEqual([expect.objectContaining({
    outcome: 'refused', reasonCode: 'token_refused', operation: 'submit', sessionId, turnId: 'turn-1',
  })]);
});

it('pins the verification audience to the registered resource, never to the request origin', async () => {
  // The deployment registers one RFC 8707 resource; the next request arrives on another origin.
  const registered = 'https://sentropic.sent-tech.ca/api/v1/auth/session/turn/v1';
  const requestOriginResource = 'https://other-origin.test/api/v1/auth/session/turn/v1';
  vi.stubEnv('SESSION_TURN_RESOURCE_URI', '');
  vi.stubEnv('OAUTH_ISSUER_URL', 'https://sentropic.sent-tech.ca');
  try {
    const accepted = await authorizeWith({
      origin: 'other-origin.test', resource: null,
      token: await mint({ sub: principalId, scope: SESSION_TURN_SCOPES.submit }, registered),
    });
    expect(accepted.authority).not.toBeNull();
    expect(accepted.records[0]).toMatchObject({ outcome: 'accepted', operation: 'submit' });

    const derived = await authorizeWith({
      origin: 'other-origin.test', resource: null,
      token: await mint({ sub: principalId, scope: SESSION_TURN_SCOPES.submit }, requestOriginResource),
    });
    expect(derived.authority).toBeNull();
    expect(derived.records[0]).toMatchObject({ outcome: 'refused', reasonCode: 'token_refused' });
  } finally {
    vi.unstubAllEnvs();
  }
});

it('keeps the read scope read-only: submit and cancel refuse it, stream accepts it', async () => {
  for (const operation of ['submit', 'cancel']) {
    const { authority, records } = await authorizeWith({ token: readToken, operation });
    expect(authority).toBeNull();
    expect(records[0]).toMatchObject({ outcome: 'refused', reasonCode: 'scope_refused', operation });
  }
  const read = await authorizeWith({ token: readToken, operation: 'stream' });
  expect(read.authority).not.toBeNull();
  expect(read.records[0]).toMatchObject({ outcome: 'accepted', operation: 'stream' });
});

it('lets the submit scope stop its own turn', async () => {
  const { authority, records } = await authorizeWith({ token: submitToken, operation: 'cancel' });
  expect(authority?.binding.sessionId).toBe(sessionId);
  expect(records[0]).toMatchObject({ outcome: 'accepted', operation: 'cancel' });
});

it('fences the lease on the active generation, not only on the binding write', async () => {
  // Renewed inside the active generation: the lease carries that generation and its deadline.
  const inside = await authorizeWith({ token: submitToken, generationStartedAt: new Date(NOW - 120_000).toISOString() });
  expect(inside.authority).toMatchObject({
    lease: { sessionRef: { sessionId }, generationId, expiresAt: NOW - 60_000 + leaseSeconds * 1000 },
  });
  expect(inside.records[0]).toMatchObject({ outcome: 'accepted', operation: 'submit' });

  // The same unexpired binding, renewed before the generation that now serves the turn started: a
  // cutover invalidates it until the client renews explicitly.
  const crossed = await authorizeWith({ token: submitToken, generationStartedAt: new Date(NOW - 30_000).toISOString() });
  expect(crossed.authority).toBeNull();
  expect(crossed.records[0]).toMatchObject({ outcome: 'refused', reasonCode: 'generation_stale' });
});

it('refuses a stale generation, an expired lease, a non-member and a foreign binding', async () => {
  const cases = [
    [{ token: submitToken, turnGenerationId: 'generation-0' }, 'generation_stale'],
    [{ token: submitToken, activeGenerationId: 'generation-2' }, 'generation_stale'],
    [{ token: submitToken, session: binding({ updatedAt: new Date(NOW - leaseSeconds * 1000).toISOString() }),
      generationStartedAt: new Date(NOW - 3_600_000).toISOString() }, 'lease_expired'],
    [{ token: submitToken, membership: null }, 'non_member'],
    [{ token: submitToken, session: binding({ principalId: 'actor-2' }) }, 'binding_refused'],
    [{ token: submitToken, session: binding({ status: 'detached' }) }, 'binding_refused'],
    [{ token: submitToken, session: binding({ tenantId: 'tenant-2' }) }, 'binding_refused'],
    [{ token: submitToken, session: null }, 'binding_refused'],
  ] as const;
  for (const [options, reasonCode] of cases) {
    const { authority, records } = await authorizeWith({ ...options });
    expect(authority).toBeNull();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ outcome: 'refused', reasonCode });
  }
});

it('requires workspace authorization, not merely an approved tenant membership', async () => {
  // The caller is an approved member of the tenant but holds no role on the turn's workspace.
  const { authority, records } = await authorizeWith({ token: submitToken, workspaceAccess: false });
  expect(authority).toBeNull();
  expect(records).toEqual([expect.objectContaining({
    outcome: 'refused', reasonCode: 'workspace_refused', operation: 'submit',
    principalId, tenantId, workspaceId, sessionId, turnId: 'turn-1',
  })]);
});

it('records audit entries that carry no token and no task plaintext', async () => {
  const task = 'Read the secret deployment notes';
  const records: AuditRecord[] = [];
  const authorizer = createSessionTurnAuthorizer({
    issuer: ISSUER, resource: RESOURCE, keySource, leaseSeconds, now: () => NOW,
    membership: async () => ({ tenantId }), workspaceAccess: async () => true,
    binding: async () => binding(),
    generation: () => ({ createdAt: new Date(NOW - 120_000).toISOString(), generationId, status: 'active' }),
    audit: record => records.push(record as AuditRecord),
  });
  const request = new Request(`https://sentropic.sent-tech.ca/api/v1/auth/session/turn/v1/submit`, {
    method: 'POST', headers: { authorization: `Bearer ${submitToken}` },
    body: JSON.stringify({ sessionId, workspaceId, generationId, turnId: 'turn-1', task }),
  });
  expect(await authorizer.authorize(request, { sessionId, workspaceId, turnId: 'turn-1', generationId })).not.toBeNull();
  const serialized = JSON.stringify(records);
  expect(serialized).not.toContain(submitToken);
  expect(serialized).not.toContain(task);
  expect(serialized).not.toContain('Bearer');
});
