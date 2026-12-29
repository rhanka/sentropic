// BR-39m A0-bis — SCREEN-DRIVEN SSO smoke for the standalone IdP.
//
// Proves the IdP serves its OWN login/consent screens AT ITS OWN ORIGIN and that
// the OAuth authorization_code flow can be completed by driving those served
// screens in a real (headless Chromium) browser — not by calling the bare API.
//
// Deterministic, no WebAuthn / maildev: a verified user + session token are
// pre-seeded by `screen-smoke-seed.ts` (api image) and injected as the IdP
// `session` cookie here. The browser then:
//   1. navigates GET /authorize -> asserts the IdP REDIRECTED to its OWN served
//      /auth/login screen and that the @sentropic/auth-ui login component mounted;
//   2. with the seeded session cookie, re-enters /authorize via the `continue`
//      param -> lands on the IdP-served /auth/oauth/consent screen;
//   3. clicks the real "Approve" button rendered by the served consent screen;
//   4. captures the authorization code on the redirect_uri;
//   5. exchanges the code for tokens and verifies id_token iss/aud/nonce/sub.
//
// Run (inside the e2e/playwright image, reaching the live IdP):
//   IDP_BASE_URL=http://auth-idp:8787 USER_ID=... SESSION_TOKEN=... \
//     npx tsx apps/auth-idp/screen-smoke.ts
//
// For the words and expiry checks, set SCREEN_SMOKE_WORDS=1 and point IDP_BASE_URL
// at a localhost server serving the built web app. This mode uses fixture API
// responses, a virtual passkey and an optional SCREEN_SMOKE_CAPTURE_DIR.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';

import { chromium, type Page } from 'playwright';

const IDP_BASE_URL = (process.env.IDP_BASE_URL ?? 'http://localhost:8787').replace(/\/$/, '');
const USER_ID = process.env.USER_ID ?? '';
const SESSION_TOKEN = process.env.SESSION_TOKEN ?? '';
const TEST_EMAIL = process.env.SCREEN_SMOKE_EMAIL ?? 'idp-screen-smoke@example.com';

const CLIENT_ID = 'design-system';
const CLIENT_SECRET = 'design-system-secret-dev-only';
// The RP redirect_uri must be a registered design-system redirect; we only need
// its origin to be reachable enough to read the `code` query param off the 302
// target — Playwright captures the navigation URL, the page itself is irrelevant.
const REDIRECT_URI = process.env.SCREEN_SMOKE_REDIRECT_URI ?? 'http://localhost:5399/auth/oauth/callback';
const CODE_VERIFIER = 'idp-screen-smoke-code-verifier-with-enough-entropy-0123456789';
const NONCE = 'idp-screen-smoke-nonce';
const STATE = 'idp-screen-smoke-state';

function fail(msg: string): never {
  console.error(`SCREEN-SMOKE FAIL: ${msg}`);
  process.exit(1);
}

const codeChallenge = createHash('sha256').update(CODE_VERIFIER).digest('base64url');

const buildAuthorizeUrl = (clientId = CLIENT_ID, redirectUri = REDIRECT_URI): string => {
  const u = new URL('/api/v1/auth/oauth/authorize', IDP_BASE_URL);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('client_id', clientId);
  u.searchParams.set('redirect_uri', redirectUri);
  u.searchParams.set('scope', 'openid profile email');
  u.searchParams.set('code_challenge', codeChallenge);
  u.searchParams.set('code_challenge_method', 'S256');
  u.searchParams.set('state', STATE);
  u.searchParams.set('nonce', NONCE);
  return u.toString();
};

const checkLoopbackConsent = async (page: Page): Promise<void> => {
  const callbackPort = 33418;
  const callbackPath = '/callback';
  const callbackBody = 'Loopback callback reached';
  const callback = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (req.method !== 'GET' || path !== callbackPath) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/plain' }).end(callbackBody);
  });
  await new Promise<void>((resolve, reject) => {
    callback.once('error', reject);
    callback.listen(callbackPort, '127.0.0.1', resolve);
  });
  try {
    for (const host of ['localhost', '127.0.0.1']) {
      const clientId = `idp-screen-smoke-${host}`;
      const callbackOrigin = `http://${host}:${callbackPort}`;
      const refused = await page.request.get(
        buildAuthorizeUrl(clientId, `${callbackOrigin}/unregistered`),
        { maxRedirects: 0 },
      );
      if (refused.status() !== 400 || refused.headers()['location']) {
        fail(`unregistered ${host} callback path was not rejected without a redirect`);
      }
      const error = await refused.json();
      if (
        error.error !== 'invalid_request' ||
        error.error_description !== 'redirect_uri is not registered for this client.'
      ) {
        fail(`unexpected error for the unregistered ${host} callback path`);
      }

      const consent = await page.goto(buildAuthorizeUrl(clientId, `${callbackOrigin}${callbackPath}`));
      if (!consent?.ok() || new URL(page.url()).pathname !== '/auth/oauth/consent') {
        fail(`first ${host} authorization did not reach consent`);
      }
      const csp = consent?.headers()['content-security-policy'] ?? '';
      const directives = csp.split(';').map((part) => part.trim());
      const formAction = directives.find((part) => part.startsWith('form-action '))?.split(/\s+/);
      if (!formAction?.includes(`http://${host}:*`)) {
        fail(`IdP consent CSP form-action is missing HTTP ${host}`);
      }
      // The CI target configures this RP fixture and boots the IdP in production mode.
      if (
        REDIRECT_URI === 'https://ci-rp.invalid/auth/oauth/callback' &&
        !directives.includes('upgrade-insecure-requests')
      ) {
        fail('production consent CSP is missing upgrade-insecure-requests');
      }

      const [decision] = await Promise.all([
        page.waitForResponse((response) =>
          new URL(response.url()).pathname === '/api/v1/auth/oauth/consent/decision' &&
          response.request().method() === 'POST' && response.request().isNavigationRequest(),
          { timeout: 5000 },
        ),
        page.getByRole('button', { name: /autoriser|approve/i }).click({ timeout: 5000 }),
      ]);
      if (decision.status() !== 302) fail(`${host} consent decision returned ${decision.status()}`);
      // A real HTTP response and exact origin catch a blocked or HTTPS-upgraded redirect.
      await page.waitForURL((url) => url.origin === callbackOrigin && url.pathname === callbackPath, { timeout: 5000 });
      await page.getByText(callbackBody, { exact: true }).waitFor({ timeout: 5000 });
      const result = new URL(page.url());
      if (!result.searchParams.get('code') || result.searchParams.get('state') !== STATE) {
        fail(`${host} callback did not receive an authorization code and matching state`);
      }
      console.log(`SCREEN-SMOKE: first consent reached the HTTP ${host} callback; unregistered path refused`);
    }
  } finally {
    callback.close();
  }
};

// CI mounts this file alone. Exercise the built login page with a synthetic
// authenticator and API responses in a fresh context, without the seeded session.
const checkOAuthTransport = async (page: Page): Promise<void> => {
  const unavailable = 'Connexion impossible pour le moment. Réessayez dans quelques minutes.';
  const expired = 'Ce lien de connexion a expiré. Rouvrez la page que vous vouliez voir.';
  const loginButton = page.getByRole('button', { name: "Se connecter avec ma clé d'accès", exact: true });
  const timeout = { timeout: 5000 };
  const consent = '/auth/oauth/consent?state=fixture';
  const callback = 'https://example.com/callback';
  const loopback = 'http://127.0.0.1:5399/callback';
  const active = { json: { magicLinkSignIn: false } };
  const refusal = (error_description: string) => ({ status: 400, json: { error: 'invalid_request', error_description } });
  const expiry = refusal('OAuth continuation is invalid or expired.');
  const unknown = refusal('Unknown OAuth client.');
  const destination = (Location: string) => ({ status: 200, headers: { Location } });
  const refusalCallbacks = ['access_denied', 'invalid_scope'].map((error) =>
    `${callback}?${new URLSearchParams({ error, iss: IDP_BASE_URL, state: 'original+state' })}`);
  const allowed = [...refusalCallbacks, consent, '/auth/login?continue=fixture', callback, loopback];
  const allowedUrls = allowed.map((url) => new URL(url, IDP_BASE_URL).href);

  await page.addInitScript(() => {
    const bytes = new Uint8Array([1]).buffer;
    const response: AuthenticatorAssertionResponse = {
      authenticatorData: bytes, clientDataJSON: bytes, signature: bytes, userHandle: null,
    };
    navigator.credentials.get = async (): Promise<PublicKeyCredential> => ({
      id: 'AQ', rawId: bytes, type: 'public-key',
      response, authenticatorAttachment: 'platform',
      getClientExtensionResults() { return {}; },
      toJSON() { return {}; },
    });
  });

  type Reply = ReturnType<typeof refusal> | ReturnType<typeof destination> |
    typeof active | { status: number };
  let initialPolicy: Reply = active;
  let freshPolicy: Reply = active;
  let authorize: Reply = { status: 500 };
  let calls = { policy: 0, authorize: 0 };
  let caseNumber = 0;
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (route.request().isNavigationRequest() && allowedUrls.includes(url.href)) {
      return route.fulfill({ contentType: 'text/html', body: 'OAuth destination reached' });
    }
    if (url.origin !== IDP_BASE_URL) return route.abort();
    switch (url.pathname) {
      case '/api/v1/auth/oauth/login-policy':
        calls.policy++;
        return route.fulfill(calls.policy === 1 ? initialPolicy : freshPolicy);
      case '/api/v1/auth/oauth/authorize':
        calls.authorize++;
        return route.fulfill(authorize);
      case '/api/v1/auth/login/options':
        return route.fulfill({ json: { options: { challenge: 'AQ', rpId: url.hostname } } });
      case '/api/v1/auth/login/verify':
        return route.fulfill({ json: { accessToken: 'fixture', user: { id: 'fixture', email: 'auth-smoke@example.com' } } });
      case '/api/v1/auth/federation/providers':
        return route.fulfill({ json: { providers: [] } });
      default:
        return url.pathname.startsWith('/api/') ? route.abort() : route.continue();
    }
  });

  const login = async (initial: Reply, fresh: Reply = active, resume: Reply = { status: 500 }) => {
    initialPolicy = initial;
    freshPolicy = fresh;
    authorize = resume;
    calls = { policy: 0, authorize: 0 };
    await page.goto(`/auth/login?continue=transport-${++caseNumber}`);
  };
  await login({ json: { magicLinkSignIn: true } });
  await page.getByRole('heading', { name: 'Connexion par e-mail', exact: true }).waitFor(timeout);
  assert.deepEqual(calls, { policy: 1, authorize: 0 });
  await login({ status: 503 });
  await page.getByText(unavailable, { exact: true }).waitFor(timeout);
  assert.deepEqual(calls, { policy: 1, authorize: 0 });

  for (const [freshPolicy, authorizeReply, notice, count] of [
    [unknown, undefined, unavailable, 0],
    [expiry, undefined, expired, 0],
    [active, expiry, expired, 1],
    [active, unknown, unavailable, 1],
    ...['javascript:void(0)', 'http://example.com/callback', 'https://user@example.com/callback']
      .map((url) => [active, destination(url), unavailable, 1] as const),
  ] as const) {
    await login(active, freshPolicy, authorizeReply);
    await page.getByText(notice, { exact: true }).waitFor(timeout);
    assert.deepEqual(calls, { policy: 2, authorize: count });
    assert.equal(new URL(page.url()).pathname, '/auth/login');
  }

  for (const [index, url] of allowed.entries()) {
    await login(active, active, destination(url));
    await page.waitForURL(allowedUrls[index], timeout);
    assert.deepEqual(calls, { policy: 2, authorize: 1 });
  }

  for (const url of ['//example.com', '/\t/example.com', '/\\example.com', 'https://example.com', consent]) {
    await page.goto(`/auth/login?${new URLSearchParams({ returnUrl: url })}`);
    await loginButton.click(timeout);
    await page.waitForURL(new URL(url === consent ? consent : '/auth/signed-in', IDP_BASE_URL).href, timeout);
  }
  console.log('SCREEN-SMOKE: 20 OAuth policy, resume and return URL cases passed');
};

const main = async (): Promise<void> => {
  if (!USER_ID || !SESSION_TOKEN) fail('USER_ID and SESSION_TOKEN must be provided by the seed step');

  // 0. Discovery (the IdP advertises its own issuer; used for id_token iss check).
  const discoveryRes = await fetch(new URL('/.well-known/openid-configuration', IDP_BASE_URL));
  if (!discoveryRes.ok) fail(`discovery failed ${discoveryRes.status}`);
  const discovery = (await discoveryRes.json()) as { issuer?: string };
  const expectedIssuer = discovery.issuer ?? IDP_BASE_URL;
  console.log(`SCREEN-SMOKE: discovery OK, issuer=${expectedIssuer}`);

  // The IdP ships a prod-oriented CSP (`upgrade-insecure-requests`) + HSTS. Over
  // a plain-HTTP test origin that forces subresource requests to HTTPS and
  // breaks the /_app assets. Tell Chromium to treat the HTTP IdP origin as a
  // secure context (same `--unsafely-treat-insecure-origin-as-secure` pattern
  // the product e2e suite uses) so the prod security headers stay UNCHANGED.
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      `--unsafely-treat-insecure-origin-as-secure=${IDP_BASE_URL}`,
      '--allow-insecure-localhost',
    ],
  });
  try {
    const context = await browser.newContext({ baseURL: IDP_BASE_URL });
    const page = await context.newPage();
    page.on('console', (msg) => {
      if (msg.type() === 'error') console.error(`  [browser console.error] ${msg.text()}`);
    });
    page.on('pageerror', (err) => console.error(`  [browser pageerror] ${err.message}`));
    page.on('requestfailed', (req) =>
      console.error(`  [browser requestfailed] ${req.url()} :: ${req.failure()?.errorText ?? ''}`),
    );

    // 1. Unauthenticated authorize -> the IdP must redirect to its OWN served
    //    login screen, and the @sentropic/auth-ui login component must mount.
    await page.goto(buildAuthorizeUrl(), { waitUntil: 'networkidle' });
    const afterAuthorize = new URL(page.url());
    if (afterAuthorize.origin !== new URL(IDP_BASE_URL).origin) {
      fail(`login screen not served at the IdP origin: ${page.url()}`);
    }
    if (!afterAuthorize.pathname.startsWith('/auth/login')) {
      fail(`authorize did not land on the served /auth/login screen: ${page.url()}`);
    }
    const continuation = afterAuthorize.searchParams.get('continue');
    if (!continuation) fail(`served login screen missing the OAuth continuation: ${page.url()}`);
    await page
      .getByRole('heading', { name: /connexion|sign in/i })
      .waitFor({ state: 'visible', timeout: 5000 });
    // The passkey screen is the shared design-system <st-login-screen> element.
    await page.locator('st-login-screen').waitFor({ state: 'visible', timeout: 5000 });
    console.log('SCREEN-SMOKE: /authorize -> served /auth/login screen mounted (auth-ui) OK');

    // 1a. Federation buttons follow the server configuration only. CI configures an inert GitHub
    //     client and no Google client, so the list must answer, list GitHub, and show no Google.
    const listResponse = await page.request.get(`${IDP_BASE_URL}/api/v1/auth/federation/providers`);
    if (!listResponse.ok()) fail(`federation provider list failed ${listResponse.status()}`);
    const listed = ((await listResponse.json()) as { providers?: Array<{ id: string; label: string }> }).providers;
    if (!Array.isArray(listed)) fail('federation provider list has no providers array');
    if (!listed!.some((provider) => provider.id === 'github')) fail('configured GitHub provider is not listed');
    for (const provider of listed!) {
      await page
        .getByRole('button', { name: new RegExp(provider.label, 'i') })
        .waitFor({ state: 'visible', timeout: 5000 });
    }
    if (!listed!.some((provider) => provider.id === 'google')
      && (await page.getByRole('button', { name: /google/i }).count()) > 0) {
      fail('login screen shows a Google button while Google is not configured');
    }
    // The start route sends the provider back to THIS host's callback (per-host redirect URI).
    const start = await page.request.get(
      `${IDP_BASE_URL}/api/v1/auth/federation/github/start?continue=${encodeURIComponent(continuation!)}`,
      { maxRedirects: 0 },
    );
    const upstream = new URL(start.headers()['location'] ?? 'about:blank');
    if (start.status() !== 302 || upstream.host !== 'github.com') fail(`GitHub start did not redirect upstream: ${start.status()}`);
    const expectedCallback = `${IDP_BASE_URL}/api/v1/auth/federation/github/callback`;
    if (upstream.searchParams.get('redirect_uri') !== expectedCallback) {
      fail(`GitHub redirect_uri ${upstream.searchParams.get('redirect_uri')} != ${expectedCallback}`);
    }
    console.log(`SCREEN-SMOKE: federation buttons match the configured providers (${listed!.length}) OK`);

    // 1a'. A provider without a verified email lands on the served email-verification screen.
    await page.goto('/auth/federation/verify-email?provider=github', { waitUntil: 'networkidle' });
    await page.getByRole('heading', { name: /confirmez votre e-mail|confirm your email/i })
      .waitFor({ state: 'visible', timeout: 5000 });
    await page.goto(`/auth/login?continue=${encodeURIComponent(continuation!)}`, { waitUntil: 'networkidle' });
    console.log('SCREEN-SMOKE: /auth/federation/verify-email screen served OK');

    // 1b. Register link forwards `continue` (and `login_hint` when present), and
    //     register's login link forwards it back.
    const registerLink = page.getByRole('link', { name: /première visite \? créer mon compte|first visit\? create my account/i });
    const registerHref = await registerLink.getAttribute('href');
    if (!registerHref || !registerHref.includes('continue=')) {
      fail(`login screen register link dropped continue param: ${registerHref}`);
    }
    await registerLink.click();
    await page.waitForURL((url) => url.pathname.startsWith('/auth/register'), { timeout: 5000 });
    const afterRegister = new URL(page.url());
    if (afterRegister.searchParams.get('continue') !== continuation) {
      fail(`register screen lost OAuth continuation: ${page.url()}`);
    }
    const backToLoginLink = page.getByRole('link', { name: /se connecter|sign in/i });
    await backToLoginLink.click();
    await page.waitForURL((url) => url.pathname.startsWith('/auth/login'), { timeout: 5000 });
    if (new URL(page.url()).searchParams.get('continue') !== continuation) {
      fail(`register->login link lost OAuth continuation: ${page.url()}`);
    }
    console.log('SCREEN-SMOKE: /auth/login <-> /auth/register preserves OAuth continue OK');

    const french = (await page.locator('html').getAttribute('lang')) === 'fr';
    const expired = french
      ? 'Ce lien de connexion a expiré. Rouvrez la page que vous vouliez voir.'
      : 'This sign-in link has expired. Open the page you wanted to see again.';
    for (const route of ['login', 'register']) {
      await page.goto(`/auth/${route}?continue=expired-smoke-fixture`);
      const notice = page.getByRole('status').filter({ hasText: expired });
      await notice.waitFor({ state: 'visible', timeout: 5000 });
      if (await page.locator('form, st-login-screen').count() || await notice.locator('a, button').count()) {
        fail(`expired continuation on ${route} left a form or an unverified return control`);
      }
    }
    console.log('SCREEN-SMOKE: expired continuation replaces both auth forms');

    // 1c. Magic-link verify page requires one click before calling /magic-link/verify
    //     so mail scanners do not consume the single-use token on page load.
    let verifyRequestsOnLoad = 0;
    const trackVerify = (req: { url(): string; method(): string }) => {
      if (req.method() === 'POST' && req.url().includes('/api/v1/auth/magic-link/verify')) {
        verifyRequestsOnLoad += 1;
      }
    };
    page.on('request', trackVerify);
    await page.goto('/auth/magic-link/verify?token=scanner-guard-probe', { waitUntil: 'networkidle' });
    const confirmBtn = page.getByRole('button', { name: /confirmer et se connecter|confirm and sign in/i });
    await confirmBtn.waitFor({ state: 'visible', timeout: 5000 });
    page.off('request', trackVerify);
    if (verifyRequestsOnLoad !== 0) {
      fail(`magic-link/verify fired ${verifyRequestsOnLoad} verify POST(s) before user click`);
    }
    console.log('SCREEN-SMOKE: /auth/magic-link/verify scanner-safe one-click confirm OK');

    // 2. Inject the seeded IdP session cookie (deterministic stand-in for a real
    //    passkey login), then resume authorize via the served screen's `continue`.
    await context.addCookies([
      {
        name: 'session',
        value: SESSION_TOKEN,
        url: IDP_BASE_URL,
        httpOnly: true,
        sameSite: 'Lax',
      },
    ]);

    // 3. Re-enter authorize with the continuation -> lands on the served consent
    //    screen. The consent approval will navigate the browser to the RP
    //    redirect_uri (an origin we don't host); intercept that request to
    //    capture the authorization code WITHOUT depending on the RP being up.
    const redirectBase = REDIRECT_URI.split('?')[0]!;
    const captured: { codeUrl?: string } = {};
    await context.route(`${redirectBase}*`, async (route) => {
      captured.codeUrl = route.request().url();
      await route.fulfill({ status: 200, contentType: 'text/html', body: 'captured' });
    });
    // BR-39r: the native-form consent navigates the RP via a real top-level 302 (not the old
    // window.location.assign). context.route does not reliably intercept that redirect-follow, but
    // the request event fires with the code-bearing URL (even when the unhosted RP then refuses the
    // connection). Capture it here so the smoke proves the server-302 carried the code.
    context.on('request', (req) => {
      const url = req.url();
      if (!captured.codeUrl && url.startsWith(redirectBase)) captured.codeUrl = url;
    });

    const resumeUrl = new URL('/api/v1/auth/oauth/authorize', IDP_BASE_URL);
    resumeUrl.searchParams.set('continue', continuation);
    const resumed = await page.request.get(resumeUrl.toString(), {
      headers: { 'X-IdP-Web-Resume': '1' },
      maxRedirects: 0,
    });
    const location = resumed.headers()['location'];
    if (resumed.status() !== 200 || resumed.headers()['cache-control'] !== 'no-store' || !location) {
      fail(`authorize did not expose a non-cacheable web destination (HTTP ${resumed.status()})`);
    }
    const consentUrl = new URL(location, IDP_BASE_URL);
    if (consentUrl.origin !== new URL(IDP_BASE_URL).origin || consentUrl.pathname !== '/auth/oauth/consent') {
      fail('authorize did not return the IdP consent URL');
    }
    await page.goto(consentUrl.toString(), { waitUntil: 'networkidle' });

    const afterResume = new URL(page.url());
    if (!afterResume.pathname.startsWith('/auth/oauth/consent')) {
      fail(`authorize-with-session did not land on the served /auth/oauth/consent screen: ${page.url()}`);
    }
    // The served consent screen renders the real auth-ui consent UI + Approve btn.
    // Role-based selectors (not stale CSS classes): the DS-native conversion replaced the old
    // `.auth-ui-*` classes, and BR-39r makes the actions a native <form> with submit Buttons.
    const approveButton = page.getByRole('button', { name: /autoriser|approve/i });
    await approveButton.waitFor({ state: 'visible', timeout: 5000 });
    console.log('SCREEN-SMOKE: resume -> served /auth/oauth/consent screen mounted (auth-ui) OK');

    // 4. Click the real Approve button -> the screen submits the decision and
    //    navigates the browser to the redirect_uri with the authorization code,
    //    which our route interceptor captures.
    await approveButton.click();
    await page.waitForFunction(() => true, { timeout: 1000 }).catch(() => undefined);
    for (let i = 0; i < 80 && !captured.codeUrl; i += 1) {
      await page.waitForTimeout(100);
    }
    const codeUrl = captured.codeUrl;
    if (!codeUrl) fail('Approve did not navigate to the redirect_uri with a code within timeout');
    const code = new URL(codeUrl).searchParams.get('code');
    const returnedState = new URL(codeUrl).searchParams.get('state');
    if (!code) fail(`no authorization code on the redirect_uri after Approve: ${codeUrl}`);
    if (returnedState !== STATE) fail(`state mismatch on redirect: ${returnedState} != ${STATE}`);
    console.log('SCREEN-SMOKE: clicked Approve on the served screen -> authorization code OK');

    // 5. Exchange the code for tokens and verify the id_token binds to our user.
    const tokenRes = await fetch(new URL('/api/v1/auth/oauth/token', IDP_BASE_URL), {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: `Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64')}`,
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: code!,
        code_verifier: CODE_VERIFIER,
        redirect_uri: REDIRECT_URI,
        client_id: CLIENT_ID,
      }),
    });
    if (!tokenRes.ok) fail(`/token exchange failed ${tokenRes.status}: ${await tokenRes.text()}`);
    const tokens = (await tokenRes.json()) as {
      access_token: string;
      id_token?: string;
      token_type: string;
      scope?: string;
    };
    if (tokens.token_type !== 'Bearer') fail(`unexpected token_type ${tokens.token_type}`);
    if (!tokens.id_token) fail('missing id_token');
    if (tokens.scope !== 'openid profile email') fail(`unexpected scope ${tokens.scope}`);

    const claims = JSON.parse(
      Buffer.from(tokens.id_token!.split('.')[1]!, 'base64url').toString('utf8'),
    ) as Record<string, unknown>;
    if (claims.iss !== expectedIssuer) fail(`id_token iss ${String(claims.iss)} != ${expectedIssuer}`);
    if (claims.aud !== CLIENT_ID) fail(`id_token aud ${String(claims.aud)} != ${CLIENT_ID}`);
    if (claims.nonce !== NONCE) fail(`id_token nonce mismatch: ${String(claims.nonce)}`);
    if (claims.sub !== USER_ID) fail(`id_token sub ${String(claims.sub)} != ${USER_ID}`);
    console.log('SCREEN-SMOKE: /token -> id_token (iss/aud/nonce/sub verified) OK');

    // 6. userinfo cross-check (Bearer) — identity claims match the seeded user.
    const userInfoRes = await fetch(new URL('/api/v1/auth/oauth/userinfo', IDP_BASE_URL), {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    });
    if (!userInfoRes.ok) fail(`/userinfo failed ${userInfoRes.status}: ${await userInfoRes.text()}`);
    const userInfo = (await userInfoRes.json()) as Record<string, unknown>;
    if (userInfo.sub !== USER_ID) fail(`userinfo sub ${String(userInfo.sub)} != ${USER_ID}`);
    if (userInfo.email !== TEST_EMAIL) fail(`userinfo email ${String(userInfo.email)} != ${TEST_EMAIL}`);
    console.log('SCREEN-SMOKE: /userinfo -> sub/email verified OK');

    await checkLoopbackConsent(page);

    const transportContext = await browser.newContext({ baseURL: IDP_BASE_URL, locale: 'fr-FR' });
    try {
      await checkOAuthTransport(await transportContext.newPage());
    } finally {
      await transportContext.close();
    }

    console.log(
      'SCREEN-SMOKE PASS: design-system authorization and both HTTP loopback callbacks completed',
    );
  } finally {
    await browser.close();
  }
  process.exit(0);
};

const run = process.env.SCREEN_SMOKE_WORDS === '1'
  ? import('./smoke/auth-words-screens.ts').then(({ runAuthWordsSmoke }) => runAuthWordsSmoke(IDP_BASE_URL))
  : main();
run.catch((err) => fail(err instanceof Error ? (err.stack ?? err.message) : String(err)));
