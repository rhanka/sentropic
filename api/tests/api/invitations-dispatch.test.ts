import { createHash } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';

import { app } from '../../src/app';
import { db } from '../../src/db/client';
import { serviceClients } from '../../src/db/schema';
import { createJwksAdapter } from '../../src/services/auth/jwks-adapter';
import { bindCmServiceClientTenant } from '../../src/services/identity/cm-service-clients';
import { createCmTenant } from '../../src/services/identity/cm-tenancy';
import { runCmIdentityWrite } from '../../src/services/identity/cm-transaction';
import { cmDeleteTenants, cmQuery, cmTable } from '../utils/cm-identity-test-store';

const ISSUER = 'http://localhost:9197';
const RESOURCE = ISSUER;
const TOKEN_URL = `${ISSUER}/api/v1/oauth/token`;
const INVITE_URL = 'http://localhost:9197/api/v1/invitations';
const CLIENT_A = 'test-invite-pages';
const SECRET_A = 'test-invite-pages-secret-dev-only';
const CLIENT_B = 'test-invite-other';
const SECRET_B = 'test-invite-other-secret-dev-only';
const TENANT = 'test-invite-dispatch-tenant';

const seedClient = async (clientId: string, secret: string, scopes: string[]): Promise<void> => {
  const now = new Date();
  const values = {
    allowedScopes: scopes,
    clientId,
    clientSecretHash: createHash('sha256').update(secret).digest('hex'),
    createdAt: now,
    displayName: 'Test Invite Client',
    dpopBoundAccessTokens: false,
    id: `test-invite-${clientId}`,
    resourceIndicators: [RESOURCE],
    revokedAt: null,
  };
  await db.insert(serviceClients).values(values).onConflictDoUpdate({
    set: { allowedScopes: values.allowedScopes, clientSecretHash: values.clientSecretHash,
      resourceIndicators: values.resourceIndicators, revokedAt: null },
    target: serviceClients.clientId,
  });
};

const ensureActiveSigningKey = async (kid: string) => {
  const jwks = createJwksAdapter();
  if (await jwks.getActiveKey()) return;
  try { await jwks.generateAndStoreNewKey({ kid }); }
  catch (error) { if (!String(error).includes('duplicate key value')) throw error; }
};

const mintToken = async (scope: string, clientId: string, secret: string,
  resource: string = RESOURCE): Promise<string> => {
  const response = await app.request(TOKEN_URL, {
    body: new URLSearchParams({ grant_type: 'client_credentials', resource, scope }).toString(),
    headers: { authorization: `Basic ${Buffer.from(`${clientId}:${secret}`, 'utf8').toString('base64')}`,
      'content-type': 'application/x-www-form-urlencoded' },
    method: 'POST',
  });
  expect(response.status).toBe(200);
  return ((await response.json()) as { access_token: string }).access_token;
};

const codeOf = async (response: Response): Promise<{ status: number; code: string }> => {
  const body = (await response.json()) as { error?: { code?: string } };
  return { status: response.status, code: body.error?.code ?? '' };
};

describe('N11 platform dispatch', () => {
  beforeEach(async () => {
    await ensureActiveSigningKey('test-invite-kid');
    await seedClient(CLIENT_A, SECRET_A, ['invitations:issue', 'service:read']);
    await seedClient(CLIENT_B, SECRET_B, ['invitations:issue']);
    await createCmTenant({ tenantId: TENANT, slug: TENANT, status: 'active' }).catch(() => {});
    await runCmIdentityWrite((tx) => bindCmServiceClientTenant(tx, CLIENT_A, TENANT));
    await runCmIdentityWrite((tx) => bindCmServiceClientTenant(tx, CLIENT_B, TENANT));
    process.env.INVITE_PRODUCT_BINDINGS_JSON = JSON.stringify([
      { clientId: CLIENT_A, entryUrl: 'https://pages.sent-tech.ca/invitations/{id}' }]);
  });

  afterEach(async () => {
    delete process.env.INVITE_PRODUCT_BINDINGS_JSON;
    await db.delete(serviceClients).where(eq(serviceClients.clientId, CLIENT_A));
    await db.delete(serviceClients).where(eq(serviceClients.clientId, CLIENT_B));
    await cmQuery(`DELETE FROM ${cmTable('cm_service_clients')} WHERE client_id IN ($1, $2)`,
      [CLIENT_A, CLIENT_B]);
    await cmDeleteTenants([TENANT]);
  });

  it('RED: refuses a request without Authorization', async () => {
    const response = await app.request(INVITE_URL, { method: 'POST' });
    expect(await codeOf(response)).toEqual({ status: 401, code: 'invalid_token' });
  });

  it('RED: refuses an unknown authorization scheme', async () => {
    const response = await app.request(INVITE_URL,
      { headers: { authorization: 'Token abc' }, method: 'POST' });
    expect(await codeOf(response)).toEqual({ status: 401, code: 'invalid_token' });
  });

  it('RED: Cookie and Origin are refused before the scheme is read', async () => {
    const response = await app.request(INVITE_URL,
      { headers: { authorization: 'Token abc', cookie: 'session=abc' }, method: 'POST' });
    expect(await codeOf(response)).toEqual({ status: 400, code: 'invalid_request' });
  });

  it('RED: dispatch 401s carry the guard message and WWW-Authenticate envelope', async () => {
    const missing = await app.request(INVITE_URL, { method: 'POST' });
    expect(missing.status).toBe(401);
    expect(await missing.json()).toEqual({ error: { code: 'invalid_token',
      message: 'Authorization header is required.' } });
    expect(missing.headers.get('www-authenticate')).toBe(
      'Bearer error="invalid_token", error_description="Authorization header is required."');
    const scheme = await app.request(INVITE_URL,
      { headers: { authorization: 'Token abc' }, method: 'POST' });
    expect(scheme.status).toBe(401);
    expect(await scheme.json()).toEqual({ error: { code: 'invalid_token',
      message: 'Unsupported authorization scheme.' } });
    expect(scheme.headers.get('www-authenticate')).toBe(
      'Bearer error="invalid_token", error_description="Unsupported authorization scheme."');
  });

  it('RED: garbage bearer and wrong audience are invalid tokens', async () => {
    const garbage = await app.request(INVITE_URL,
      { headers: { authorization: 'Bearer garbage' }, method: 'POST' });
    expect(await codeOf(garbage)).toEqual({ status: 401, code: 'invalid_token' });
    await db.update(serviceClients).set({ resourceIndicators: [RESOURCE, `${RESOURCE}/other`] })
      .where(eq(serviceClients.clientId, CLIENT_A));
    const other = await mintToken('invitations:issue', CLIENT_A, SECRET_A, `${RESOURCE}/other`);
    const foreign = await app.request(INVITE_URL,
      { headers: { authorization: `Bearer ${other}` }, method: 'POST' });
    expect(await codeOf(foreign)).toEqual({ status: 401, code: 'invalid_token' });
  });

  it('RED: refuses a token without the invitation scope', async () => {
    const token = await mintToken('service:read', CLIENT_A, SECRET_A);
    const response = await app.request(INVITE_URL,
      { headers: { authorization: `Bearer ${token}` }, method: 'POST' });
    expect(await codeOf(response)).toEqual({ status: 403, code: 'insufficient_scope' });
  });

  it('RED: refuses an unbound client', async () => {
    const token = await mintToken('invitations:issue', CLIENT_B, SECRET_B);
    const response = await app.request(INVITE_URL,
      { headers: { authorization: `Bearer ${token}` }, method: 'POST' });
    expect(await codeOf(response)).toEqual({ status: 403, code: 'forbidden' });
  });

  it('RED: refuses Cookie or Origin beside a bearer', async () => {
    const token = await mintToken('invitations:issue', CLIENT_A, SECRET_A);
    const headers = { authorization: `Bearer ${token}` };
    const withCookie = await app.request(INVITE_URL,
      { headers: { ...headers, cookie: 'session=abc' }, method: 'POST' });
    expect(await codeOf(withCookie)).toEqual({ status: 400, code: 'invalid_request' });
    const withOrigin = await app.request(INVITE_URL,
      { headers: { ...headers, origin: 'https://pages.sent-tech.ca' }, method: 'POST' });
    expect(await codeOf(withOrigin)).toEqual({ status: 400, code: 'invalid_request' });
  });
});
