import { createHash, randomUUID } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';

import { app } from '../../../src/app';
import { db } from '../../../src/db/client';
import {
  authorizationCodes,
  oauthClients,
  oauthConsents,
  oauthTokens,
  revokedTokens,
} from '../../../src/db/schema';
import { findCmUserByEmail } from '../../../src/services/identity/cm-users';
import { getWebAuthnConfig } from '../../../src/services/webauthn-config';
import { generateTestVerificationToken } from '../../utils/auth-helper';
import { cmDeleteForEmails, cmDeleteForUsers, cmQuery, cmTable } from '../../utils/cm-identity-test-store';
import { ensureSigningKey } from '../../utils/oauth-consent-flow';
import { createSyntheticPasskey } from '../../utils/synthetic-passkey';

// Pages-shaped public site client: PKCE only, no secret, empty subject allowlist.
const CLIENT_ID = 'pages-pending-token-probe';
const REDIRECT_URI = 'http://localhost:5397/auth/oauth/callback';
const CODE_VERIFIER = 'pending-token-pkce-verifier-with-enough-entropy-1234567890';

const post = (path: string, body: unknown) => app.request(`/api/v1/auth/${path}`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});

describe('pending_admin_approval account through authorize, consent and token', () => {
  let email: string, userId: string;
  beforeEach(async () => {
    email = `pending-token-${randomUUID()}@example.com`;
    userId = '';
    await seedClient();
    await ensureSigningKey('pending-token-kid');
  });
  afterEach(async () => {
    await db.delete(authorizationCodes).where(eq(authorizationCodes.clientId, CLIENT_ID));
    await db.delete(oauthTokens).where(eq(oauthTokens.clientId, CLIENT_ID));
    await db.delete(revokedTokens).where(eq(revokedTokens.clientId, CLIENT_ID));
    await db.delete(oauthConsents).where(eq(oauthConsents.clientId, CLIENT_ID));
    await cmQuery(`DELETE FROM ${cmTable('cm_oauth_consents')} WHERE client_id = $1`, [CLIENT_ID]);
    await db.delete(oauthClients).where(eq(oauthClients.clientId, CLIENT_ID));
    if (userId) {
      const owned = await cmQuery<{ id: string }>('SELECT id FROM public.workspaces WHERE owner_user_id = $1', [userId]);
      await cmQuery('DELETE FROM public.workspaces WHERE id = ANY($1)', [owned.map(row => row.id)]);
      await cmQuery(`DELETE FROM ${cmTable('cm_workspaces')} WHERE workspace_id = ANY($1)`, [owned.map(row => row.id)]);
      await cmDeleteForUsers([userId]);
    }
    await cmDeleteForEmails([email]);
  });

  it('issues an ID token with email_verified true and no approval claim', async () => {
    // No existing helper creates this account with a session: createTestUser
    // hard-codes accountStatus 'active', and cm-registration-flow's prepare()
    // is file-local. Register the same way here; the response session is used.
    const verificationToken = await generateTestVerificationToken(email);
    const optionsRes = await post('register/options', { email, verificationToken });
    expect(optionsRes.status).toBe(200);
    const options = await optionsRes.json(), config = getWebAuthnConfig();
    const passkey = createSyntheticPasskey(config.rpID,
      typeof config.origin === 'string' ? config.origin : config.origin[0], options.userId);
    const registered = await post('register/verify', { email, verificationToken, userId: options.userId,
      credential: passkey.registration(options.options.challenge), deviceName: 'Synthetic authenticator' });
    expect(registered.status).toBe(200);
    userId = (await registered.json()).user.id;
    const sessionCookie = registered.headers.get('set-cookie')?.match(/session=[^;]+/)?.[0];
    expect(sessionCookie).toBeTruthy();
    expect(await findCmUserByEmail(email)).toMatchObject({ id: userId, accountStatus: 'pending_admin_approval' });

    const authorizeUrl = new URL('http://localhost:9197/api/v1/oauth/authorize');
    for (const [name, value] of Object.entries({ response_type: 'code', client_id: CLIENT_ID,
      redirect_uri: REDIRECT_URI, scope: 'openid profile email', code_challenge_method: 'S256',
      state: 'pending-state', nonce: 'pending-nonce' })) authorizeUrl.searchParams.set(name, value);
    authorizeUrl.searchParams.set('code_challenge', createHash('sha256').update(CODE_VERIFIER).digest('base64url'));
    const authorize = await app.request(authorizeUrl, { headers: { Cookie: sessionCookie! } });
    expect(authorize.status).toBe(302);
    const consentLocation = new URL(authorize.headers.get('location') ?? '');
    expect(consentLocation.searchParams.get('code')).toBeNull();
    const sealedState = consentLocation.searchParams.get('state');
    expect(sealedState).toBeTruthy();

    const decision = await app.request('http://localhost:9197/api/v1/oauth/consent/decision', {
      body: JSON.stringify({ decision: 'approve', state: sealedState }),
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', Cookie: sessionCookie! },
      method: 'POST',
    });
    expect(decision.status).toBe(200);
    const callback = new URL((await decision.json()).redirectTo);
    expect(callback.searchParams.get('state')).toBe('pending-state');
    const code = callback.searchParams.get('code');
    expect(code).toBeTruthy();

    const tokenRes = await app.request('http://localhost:9197/api/v1/oauth/token', {
      body: new URLSearchParams({ code: code ?? '', code_verifier: CODE_VERIFIER,
        grant_type: 'authorization_code', redirect_uri: REDIRECT_URI, client_id: CLIENT_ID }).toString(),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, method: 'POST',
    });
    expect(tokenRes.status).toBe(200);
    const payload = await tokenRes.json();
    expect(payload).toMatchObject({ scope: 'openid profile email', token_type: 'Bearer' });
    const claims = JSON.parse(Buffer.from(payload.id_token.split('.')[1], 'base64url').toString('utf8'));
    expect(claims).toMatchObject({ sub: userId, aud: CLIENT_ID, email, email_verified: true, nonce: 'pending-nonce' });
    for (const claim of ['approved', 'account_status', 'status']) expect(claim in claims).toBe(false);

    const discovered = await app.request('http://localhost:9197/.well-known/openid-configuration');
    expect(discovered.status).toBe(200);
    const document = await discovered.json();
    for (const claim of ['approved', 'account_status', 'status']) expect(document.claims_supported).not.toContain(claim);
  });
});

const seedClient = async (): Promise<void> => {
  const now = new Date();
  const values = {
    allowedScopes: ['openid', 'profile', 'email'],
    allowedUserIds: [] as string[],
    clientId: CLIENT_ID,
    clientSecretHash: null,
    createdAt: now,
    dpopBoundAccessTokens: false,
    grantTypes: ['authorization_code'],
    id: 'oauth-pending-token-client',
    name: 'Pages pending probe',
    redirectUris: [REDIRECT_URI],
    requirePkce: true,
    responseTypes: ['code'],
    tokenEndpointAuthMethod: 'none',
    updatedAt: now,
  };
  await db.insert(oauthClients).values(values).onConflictDoUpdate({
    set: { allowedScopes: values.allowedScopes, allowedUserIds: values.allowedUserIds,
      clientSecretHash: null, redirectUris: values.redirectUris,
      tokenEndpointAuthMethod: 'none', updatedAt: now },
    target: oauthClients.clientId,
  });
};
