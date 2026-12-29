import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, type Page } from 'playwright';

export const email = 'auth-smoke@example.com';

type Phase = 'active' | 'expired' | 'late' | 'unsafe' | 'lost-session';
export interface AuthWordsFixture {
  capture(name: string, width: number, lang?: string): Promise<void>;
  reset(phase?: Phase): void;
  expire(): void;
  release(): void;
  counts(): number[];
}

export async function withAuthWordsFixture(
  baseURL: string,
  run: (page: Page, fixture: AuthWordsFixture) => Promise<void>,
): Promise<void> {
  const origin = new URL(baseURL);
  assert.equal(origin.hostname, 'localhost', 'Use localhost as the virtual passkey relying-party domain');
  const captureDir = process.env.SCREEN_SMOKE_CAPTURE_DIR;
  if (captureDir) await mkdir(captureDir, { recursive: true });
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    args: ['--no-sandbox', '--single-process', '--no-zygote', '--disable-dev-shm-usage'],
  });
  try {
    const page = await browser.newPage({ baseURL, locale: 'fr-FR', colorScheme: 'light' });
    await page.addInitScript(() => {
      if (location.search.includes('unsupported=1')) {
        Object.defineProperty(window, 'PublicKeyCredential', { value: undefined });
      }
      if (location.search.includes('cancelled=1')) {
        navigator.credentials.get = async () => { throw new DOMException('Prompt closed', 'NotAllowedError'); };
      }
    });
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('WebAuthn.enable');
    await cdp.send('WebAuthn.addVirtualAuthenticator', {
      options: {
        protocol: 'ctap2', transport: 'internal', hasResidentKey: true,
        hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true,
      },
    });

    let phase: Phase = 'active';
    let policyChecks = 0;
    let authorizeRequests = 0;
    let releaseCeremony: () => void;
    const holdCeremony = () => new Promise<void>((resolve) => { releaseCeremony = resolve; });
    let ceremony = holdCeremony();
    const challenge = Buffer.alloc(32, 7).toString('base64url');
    const expired = { error: 'invalid_request', error_description: 'OAuth continuation is invalid or expired.' };
    await page.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== origin.origin) return route.abort();
      const endpoint = url.pathname.replace(/^\/api\/v1\/auth\//, '');
      if (endpoint === url.pathname) return route.continue();
      const send = (json: unknown, status = 200) => route.fulfill({ status, json });
      switch (endpoint) {
        case 'oauth/login-policy':
          policyChecks++;
          if (url.searchParams.get('continue') === 'unknown-client') {
            return send({ error: 'invalid_request', error_description: 'Unknown OAuth client.' }, 400);
          }
          return phase === 'expired' || url.searchParams.get('continue') === 'expired'
            ? send(expired, 400) : send({ magicLinkSignIn: false });
        case 'oauth/authorize':
          authorizeRequests++;
          assert.equal(route.request().headers()['x-idp-web-resume'], '1');
          if (phase === 'late') return send(expired, 400);
          if (phase === 'lost-session') {
            return route.fulfill({ status: 200, headers: { Location: '/auth/login?continue=lost-session' } });
          }
          return route.fulfill({
            status: 200,
            headers: { Location: phase === 'unsafe' ? 'javascript:void(0)' : '/auth/oauth/consent?state=fixture' },
          });
        case 'oauth/consent':
          return send({ clientId: 'fixture', clientName: 'Example', scopes: [], redirectUri: 'https://example.com/callback' });
        case 'federation/providers': return send({ providers: [] });
        case 'email/verify-request': return send({ sent: true });
        case 'email/verify-code': return send({ verificationToken: 'fixture-token' });
        case 'register/options':
          if (phase === 'expired') await ceremony;
          return send({
            userId: 'fixture',
            options: {
              challenge, rp: { id: origin.hostname, name: 'Example' },
              user: { id: Buffer.from('fixture').toString('base64url'), name: email, displayName: email },
              pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
              authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
            },
          });
        case 'register/verify': return send({ accessToken: 'fixture', user: { id: 'fixture', email } });
        case 'login/options':
          return send({ options: { challenge, rpId: origin.hostname, userVerification: 'required' } });
        case 'login/verify': return send({ accessToken: 'fixture', user: { id: 'fixture', email } });
        default: return route.abort();
      }
    });

    const capture = async (name: string, width: number, lang = 'fr') => {
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${name} overflows`);
      assert.equal(await page.getByText(/WebAuthn/i).count(), 0, `${name} contains technical terms`);
      if (captureDir) await page.screenshot({ path: join(captureDir, `${lang}-${width}-${name}.png`), fullPage: true });
    };

    const fixture: AuthWordsFixture = {
      capture,
      reset(next = 'active') {
        phase = next;
        policyChecks = 0;
        authorizeRequests = 0;
        ceremony = holdCeremony();
      },
      expire() { phase = 'expired'; },
      release() { releaseCeremony(); },
      counts: () => [policyChecks, authorizeRequests],
    };
    try {
      await run(page, fixture);
    } catch (error) {
      console.error('Fixture screen:', await page.locator('body').innerText());
      throw error;
    }
  } finally {
    await browser.close();
  }
}
