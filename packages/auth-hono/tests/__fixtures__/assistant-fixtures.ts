import { createOAuthAssistants, createOAuthHmacStateCodec, createOAuthRouter } from '../../src/index.js';
import { createMemoryConsentStore, createOauthPorts } from './oauth-fixtures.js';
import { oauthChallenge } from './oauth-flow-fixtures.js';

export const ISSUER = 'https://idp.example';
export const CALLBACK = 'https://assistant.example/callback';
export const PAGES = 'https://pages.example/mcp';
export const IMMO = 'https://immo.example/mcp';
export const READ = 'pages:artifacts:read';
export const WRITE = 'pages:artifacts:write';
export const IMMO_READ = 'immo:artifacts:read';

export const assistantFixture = async (mode = 'open') => {
  const registrationSecret = () => 'test-assistant-signing-material';
  const stateCodec = createOAuthHmacStateCodec({ secret: registrationSecret() });
  let now = 0;
  const assistants = createOAuthAssistants({
    mode, registrationSecret, now: () => now,
    products: [
      { name: 'Pages', resource: PAGES, scopes: [READ, WRITE] },
      { name: 'Immo', resource: IMMO, scopes: [IMMO_READ] },
    ],
  });
  const consentStore = createMemoryConsentStore();
  const { ports, store } = await createOauthPorts({ authenticated: true, clients: [], consentStore });
  let signedIn = true;
  ports.cookies.readSessionToken = () => signedIn ? 'session-token' : null;
  store.saveAssistantClient = async client => {
    const existing = store.clients.get(client.clientId);
    if (existing) return existing;
    store.upsertClient(client);
    return client;
  };

  const router = createOAuthRouter({
    ports, assistants, stateCodec, issuer: ISSUER, consentUrl: ISSUER + '/consent', loginUrl: ISSUER + '/login',
  });
  const register = (metadata: Record<string, unknown> = {}) => router.request('/oauth/register', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Claude', redirect_uris: [CALLBACK], ...metadata }),
  });
  const registerId = async (metadata?: Record<string, unknown>) => {
    const response = await register(metadata);
    if (response.status !== 201) throw new Error('Expected successful registration, got ' + response.status);
    return ((await response.json()) as { client_id: string }).client_id;
  };
  const authorize = (clientId: string, input: Record<string, string> = {}) =>
    router.request('/oauth/authorize?' + new URLSearchParams({
      client_id: clientId, redirect_uri: CALLBACK, scope: READ, resource: PAGES, state: 'assistant-state',
      response_type: 'code', code_challenge: oauthChallenge, code_challenge_method: 'S256', ...input,
    }));
  const decide = (state: string | null, decision = 'approve', origin = ISSUER) =>
    router.request('/oauth/consent/decision', {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin },
      body: new URLSearchParams({ state: state ?? '', decision }),
    });
  return {
    assistants, authorize, consentStore, decide, ports, register, registerId, router, stateCodec, store,
    setSignedIn: (value: boolean) => { signedIn = value; },
    nextMinute: () => { now += 60_000; },
  };
};

export const responseLocation = (response: Response) => new URL(response.headers.get('location') ?? '');
