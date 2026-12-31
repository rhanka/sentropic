import { readFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { build } from 'esbuild';
import { compile } from 'svelte/compiler';
import { designSystemParts } from './design-system-parts';

import { createAuthUiError } from '../src/errors.js';
import {
  createDefaultAuthUiLabels, createDefaultOAuthConsentLabels, createFrenchAuthUiLabels, createFrenchOAuthConsentLabels,
} from '../src/labels.js';

const root = fileURLToPath(new URL('..', import.meta.url));
type Mount = (props: Record<string, unknown>) => HTMLElement;
type Mounted = {
  mount: Mount; mountVerify: Mount; mountMagicLink: Mount; mountDevices: Mount; mountIdentities: Mount;
  mountRegister: Mount; mountConsent: Mount;
  flush: () => void;
};
let client: Mounted;

// jsdom ships with the locked renderer graph that provides svelte.
const loadJsdom = () =>
  createRequire(realpathSync(join(root, 'node_modules/svelte/package.json')))('jsdom') as {
    JSDOM: new (html: string, options?: Record<string, unknown>) => { window: Window & typeof globalThis };
  };

const compileClient = async (): Promise<Mounted> => {
  const output = await build({
    stdin: {
      contents: `import { mount, flushSync } from 'svelte';
        import AuthLogin from './src/components/AuthLogin.svelte';
        import AuthFederationVerifyEmail from './src/components/AuthFederationVerifyEmail.svelte';
        import AuthMagicLinkVerify from './src/components/AuthMagicLinkVerify.svelte';
        import AuthDevices from './src/components/AuthDevices.svelte';
        import AuthLinkedIdentities from './src/components/AuthLinkedIdentities.svelte';
        import AuthRegister from './src/components/AuthRegister.svelte';
        import OAuthConsent from './src/components/OAuthConsent.svelte';
        const mountIn = component => props => {
          const target = document.createElement('div');
          document.body.append(target);
          mount(component, { target, props });
          flushSync();
          return target;
        };
        export const mountLogin = mountIn(AuthLogin);
        export const mountVerify = mountIn(AuthFederationVerifyEmail);
        export const mountMagicLink = mountIn(AuthMagicLinkVerify);
        export const mountDevices = mountIn(AuthDevices);
        export const mountIdentities = mountIn(AuthLinkedIdentities);
        export const mountRegister = mountIn(AuthRegister);
        export const mountConsent = mountIn(OAuthConsent);
        export const flush = () => flushSync();`,
      resolveDir: root,
    },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'esm',
    conditions: ['svelte', 'browser'],
    plugins: [
      designSystemParts,
      {
        // Host registration stand-in: the real element lives in @sentropic/design-system-elements.
        name: 'stub-design-system-elements',
        setup(builder) {
          builder.onResolve({ filter: /^@sentropic\/design-system-elements\// }, ({ path }) => ({ path, namespace: 'stub' }));
          const contents = `customElements.define('st-login-screen', class extends HTMLElement {});`;
          builder.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents, loader: 'js' }));
        },
      },
      {
        // The WebAuthn ceremony is stubbed per test through a global hook: the real
        // @simplewebauthn/browser would call navigator.credentials.get under jsdom.
        name: 'stub-simplewebauthn-browser',
        setup(builder) {
          builder.onResolve({ filter: /^@simplewebauthn\/browser$/ }, ({ path }) => ({ path, namespace: 'stub-webauthn' }));
          const contents = `export const startAuthentication = (input) => globalThis.__authUiTestStartAuthentication(input);
export const startRegistration = (input) => globalThis.__authUiTestStartRegistration(input);`;
          builder.onLoad({ filter: /.*/, namespace: 'stub-webauthn' }, () => ({ contents, loader: 'js' }));
        },
      },
      {
        name: 'svelte-client',
        setup(builder) {
          builder.onLoad({ filter: /\.svelte$/ }, async ({ path }) => ({
            contents: compile(await readFile(path, 'utf8'), { filename: path, generate: 'client' }).js.code,
            resolveDir: dirname(path),
            loader: 'js',
          }));
        },
      },
    ],
  });
  const { JSDOM } = loadJsdom();
  const html = '<!doctype html><html lang="fr"><body></body></html>';
  const { window } = new JSDOM(html, { pretendToBeVisual: true, url: 'http://localhost/auth/login' });
  Object.assign(window, { PublicKeyCredential: function PublicKeyCredential() {} });
  const dom = window as unknown as Record<string, unknown>;
  const shared = ['window', 'document', 'navigator', 'Event', 'CustomEvent', 'EventTarget'];
  for (const key of Object.getOwnPropertyNames(window)) {
    if (!shared.includes(key) && key in globalThis) continue;
    Object.defineProperty(globalThis, key, { value: dom[key], configurable: true, writable: true });
  }
  const mod = await import(
    /* @vite-ignore */ `data:text/javascript;base64,${Buffer.from(output.outputFiles[0].text).toString('base64')}`
  );
  const testGlobals = globalThis as Record<string, unknown>;
  testGlobals.__authUiTestStartAuthentication = () => Promise.reject(new Error('startAuthentication stub not set by test'));
  testGlobals.__authUiTestStartRegistration = () => Promise.reject(new Error('startRegistration stub not set by test'));
  return { ...mod, mount: mod.mountLogin } as Mounted;
};

const setWebAuthnCeremony = (startAuthentication: (input: unknown) => Promise<unknown>) => {
  (globalThis as Record<string, unknown>).__authUiTestStartAuthentication = startAuthentication;
};

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

const clearAutoStartMarkers = () => {
  (globalThis as unknown as { window: Window }).window.sessionStorage.clear();
};

beforeAll(async () => {
  client = await compileClient();
}, 60_000);

describe('AuthLogin design-system login screen', () => {
  it('should render <st-login-screen> with the host labels, providers and sign-up link', () => {
    const labels = createFrenchAuthUiLabels();
    const target = client.mount({
      transport: {},
      labels,
      registerHref: '/auth/register?continue=sealed',
      federationProviders: [{ id: 'google', label: 'Google', startHref: '/api/v1/auth/federation/google/start' }],
      onLoggedIn: () => undefined,
    });
    const screen = target.querySelector('st-login-screen') as HTMLElement & Record<string, unknown>;

    expect(screen).not.toBeNull();
    expect(screen.locale).toBe('fr');
    expect(screen.labels).toMatchObject({ title: 'Connexion', passkey: 'Se connecter avec WebAuthn' });
    expect(screen.providers).toEqual([{ id: 'google', label: 'Google' }]);
    expect(screen.registerHref).toBe('/auth/register?continue=sealed');
    expect(screen.disabled).toBe(false);
  });

  it('should run the passkey sign-in handler with the login hint when the screen emits st-passkey', async () => {
    const createPasskeyAuthenticationOptions = vi.fn().mockResolvedValue({
      ok: false,
      error: { code: 'network_error', message: 'Service indisponible' },
    });
    const onLoggedIn = vi.fn();
    const target = client.mount({
      transport: { createPasskeyAuthenticationOptions },
      labels: createFrenchAuthUiLabels(),
      presetEmail: 'hint@example.com',
      onLoggedIn,
    });
    const screen = target.querySelector('st-login-screen') as HTMLElement & Record<string, unknown>;

    screen.dispatchEvent(new CustomEvent('st-passkey', { bubbles: true, composed: true, cancelable: true }));
    await vi.waitFor(() => {
      client.flush();
      expect(screen.error).toBe('Service indisponible');
    });

    expect(createPasskeyAuthenticationOptions).toHaveBeenCalledWith({ email: 'hint@example.com' });
    expect(onLoggedIn).not.toHaveBeenCalled();
    expect(screen.busy).toBe(false);
  });

  it('should open the lost-device panel instead of following the link when the screen emits st-lost-device', () => {
    const target = client.mount({ transport: {}, labels: createFrenchAuthUiLabels(), onLoggedIn: () => undefined });
    const screen = target.querySelector('st-login-screen') as HTMLElement;
    const event = new CustomEvent('st-lost-device', { bubbles: true, composed: true, cancelable: true });

    screen.dispatchEvent(event);
    client.flush();

    expect(event.defaultPrevented).toBe(true);
    expect(target.querySelector('st-login-screen')).toBeNull();
    expect(target.textContent).toContain("Perte d'appareil");
  });

  it('should keep the lost-device and sign-up actions available while a passkey request is pending', async () => {
    const createPasskeyAuthenticationOptions = vi.fn(() => new Promise(() => undefined));
    const labels = createFrenchAuthUiLabels();
    const target = client.mount({ transport: { createPasskeyAuthenticationOptions }, labels, onLoggedIn: () => undefined });
    const screen = target.querySelector('st-login-screen') as HTMLElement & Record<string, unknown>;
    const passkey = () => new CustomEvent('st-passkey', { bubbles: true, composed: true, cancelable: true });

    screen.dispatchEvent(passkey());
    screen.dispatchEvent(passkey());
    await vi.waitFor(() => {
      client.flush();
      expect(screen.labels).toMatchObject({ passkey: labels.loginButtonLoading });
    });

    expect(createPasskeyAuthenticationOptions).toHaveBeenCalledTimes(1);
    expect(screen.busy).toBe(false);
    expect(screen.registerHref).toBe('/auth/register');
    screen.dispatchEvent(new CustomEvent('st-lost-device', { bubbles: true, composed: true, cancelable: true }));
    client.flush();
    expect(target.textContent).toContain("Perte d'appareil");
  });
});

describe('AuthLogin autoStartPasskey', () => {
  const session = { user: { id: 'user-1', email: 'user@example.com' } };

  it('should not start the passkey ceremony on mount by default', async () => {
    clearAutoStartMarkers();
    const startAuthentication = vi.fn().mockResolvedValue({ id: 'credential-auto' });
    setWebAuthnCeremony(startAuthentication);
    const createPasskeyAuthenticationOptions = vi.fn().mockResolvedValue({
      ok: true,
      value: { options: { challenge: 'challenge-1' } },
    });
    const verifyPasskeyAuthentication = vi.fn().mockResolvedValue({ ok: true, value: session });

    client.mount({
      transport: { createPasskeyAuthenticationOptions, verifyPasskeyAuthentication },
      labels: createFrenchAuthUiLabels(),
      oauthContinuation: 'continue-auto-default-off',
      onLoggedIn: () => undefined,
    });
    await tick();

    expect(createPasskeyAuthenticationOptions).not.toHaveBeenCalled();
    expect(startAuthentication).not.toHaveBeenCalled();
    expect(verifyPasskeyAuthentication).not.toHaveBeenCalled();
  });

  it('should run options, ceremony and verify once on mount when autoStartPasskey is set', async () => {
    clearAutoStartMarkers();
    const credential = { id: 'credential-auto' };
    const startAuthentication = vi.fn().mockResolvedValue(credential);
    setWebAuthnCeremony(startAuthentication);
    const createPasskeyAuthenticationOptions = vi.fn().mockResolvedValue({
      ok: true,
      value: { options: { challenge: 'challenge-1' } },
    });
    const verifyPasskeyAuthentication = vi.fn().mockResolvedValue({ ok: true, value: session });
    const onLoggedIn = vi.fn();

    client.mount({
      transport: { createPasskeyAuthenticationOptions, verifyPasskeyAuthentication },
      labels: createFrenchAuthUiLabels(),
      autoStartPasskey: true,
      oauthContinuation: 'continue-auto-success',
      onLoggedIn,
    });

    await vi.waitFor(() => {
      client.flush();
      expect(onLoggedIn).toHaveBeenCalledWith(session);
    });
    await tick();
    client.flush();

    expect(createPasskeyAuthenticationOptions).toHaveBeenCalledTimes(1);
    expect(createPasskeyAuthenticationOptions).toHaveBeenCalledWith({});
    expect(startAuthentication).toHaveBeenCalledTimes(1);
    expect(startAuthentication).toHaveBeenCalledWith({ optionsJSON: { challenge: 'challenge-1' } });
    expect(verifyPasskeyAuthentication).toHaveBeenCalledTimes(1);
    expect(verifyPasskeyAuthentication).toHaveBeenCalledWith({ credential });
  });

  it('should keep the passkey button after a cancelled automatic attempt and relaunch it on tap', async () => {
    clearAutoStartMarkers();
    const credential = { id: 'credential-auto' };
    const cancelled = new Error('The user cancelled the operation');
    cancelled.name = 'NotAllowedError';
    const startAuthentication = vi.fn().mockRejectedValueOnce(cancelled).mockResolvedValue(credential);
    setWebAuthnCeremony(startAuthentication);
    const createPasskeyAuthenticationOptions = vi.fn().mockResolvedValue({
      ok: true,
      value: { options: { challenge: 'challenge-1' } },
    });
    const verifyPasskeyAuthentication = vi.fn().mockResolvedValue({ ok: true, value: session });
    const onLoggedIn = vi.fn();
    const labels = createFrenchAuthUiLabels();

    const target = client.mount({
      transport: { createPasskeyAuthenticationOptions, verifyPasskeyAuthentication },
      labels,
      autoStartPasskey: true,
      oauthContinuation: 'continue-auto-cancel',
      onLoggedIn,
    });
    const screen = target.querySelector('st-login-screen') as HTMLElement & Record<string, unknown>;

    await vi.waitFor(() => {
      client.flush();
      expect(screen.error).toBe(labels.passkeyCancelled);
    });

    expect(createPasskeyAuthenticationOptions).toHaveBeenCalledTimes(1);
    expect(verifyPasskeyAuthentication).not.toHaveBeenCalled();
    expect(onLoggedIn).not.toHaveBeenCalled();
    expect(target.querySelector('st-login-screen')).not.toBeNull();
    expect(screen.disabled).toBe(false);

    screen.dispatchEvent(new CustomEvent('st-passkey', { bubbles: true, composed: true, cancelable: true }));
    await vi.waitFor(() => {
      client.flush();
      expect(onLoggedIn).toHaveBeenCalledWith(session);
    });

    expect(createPasskeyAuthenticationOptions).toHaveBeenCalledTimes(2);
    expect(startAuthentication).toHaveBeenCalledTimes(2);
    expect(verifyPasskeyAuthentication).toHaveBeenCalledTimes(1);
    expect(verifyPasskeyAuthentication).toHaveBeenCalledWith({ credential });
  });

  it('should not auto-start in magicLinkSignIn mode', async () => {
    clearAutoStartMarkers();
    const startAuthentication = vi.fn().mockResolvedValue({ id: 'credential-auto' });
    setWebAuthnCeremony(startAuthentication);
    const createPasskeyAuthenticationOptions = vi.fn().mockResolvedValue({
      ok: true,
      value: { options: { challenge: 'challenge-1' } },
    });
    const labels = createFrenchAuthUiLabels();

    const target = client.mount({
      transport: { createPasskeyAuthenticationOptions },
      labels,
      magicLinkSignIn: true,
      autoStartPasskey: true,
      oauthContinuation: 'continue-auto-magic',
      onLoggedIn: () => undefined,
    });
    await tick();
    client.flush();

    expect(createPasskeyAuthenticationOptions).not.toHaveBeenCalled();
    expect(target.querySelector('st-login-screen')).toBeNull();
    expect(target.textContent).toContain(labels.magicLinkLoginTitle);
  });

  it('should auto-start at most once per continuation per tab and again for a new continuation', async () => {
    clearAutoStartMarkers();
    const createPasskeyAuthenticationOptions = vi.fn().mockResolvedValue({
      ok: false,
      error: { code: 'network_error', message: 'Service indisponible' },
    });
    const transport = { createPasskeyAuthenticationOptions };
    const labels = createFrenchAuthUiLabels();
    const mountAuto = (oauthContinuation: string) =>
      client.mount({
        transport,
        labels,
        autoStartPasskey: true,
        oauthContinuation,
        onLoggedIn: () => undefined,
      });

    mountAuto('continue-loop-a');
    await vi.waitFor(() => {
      client.flush();
      expect(createPasskeyAuthenticationOptions).toHaveBeenCalledTimes(1);
    });

    // Redirect back to login with the same sealed continuation: no second automatic attempt.
    mountAuto('continue-loop-a');
    await tick();
    client.flush();
    expect(createPasskeyAuthenticationOptions).toHaveBeenCalledTimes(1);

    // A new continuation is a new flow and gets its own automatic attempt.
    mountAuto('continue-loop-b');
    await vi.waitFor(() => {
      client.flush();
      expect(createPasskeyAuthenticationOptions).toHaveBeenCalledTimes(2);
    });
  });
});

describe('localized refusals on the other screens', () => {
  const refused = () => createAuthUiError('rate_limited', 'Too many attempts. Try again later. (rate_limited)', {
    retryable: true, retryAfterSeconds: 120,
  });
  const press = (target: HTMLElement, name: string) => [...target.querySelectorAll('button')]
    .find((button) => button.textContent?.trim() === name)!.click();

  it.each([
    ['French', createFrenchAuthUiLabels(), "Trop d'essais. Réessayez dans environ 2 minutes."],
    ['English', createDefaultAuthUiLabels(), 'Too many attempts. Try again in about 2 minutes.'],
  ])('should say the wait in %s on the link, devices and linked accounts screens', async (_language, labels, wait) => {
    const link = client.mountMagicLink({
      transport: { verifyMagicLink: async () => ({ ok: false, error: refused() }) },
      labels, tokenSource: () => 'raw-token', onVerified: () => undefined,
    });
    client.flush();
    press(link, labels.magicLinkConfirmButton);
    const devices = client.mountDevices({
      transport: { listCredentials: async () => ({ ok: false, error: refused() }) }, labels,
    });
    const identities = client.mountIdentities({
      identities: [{ id: 'identity-1', provider: 'google' }], credentialCount: 1, labels,
      confirmUnlink: () => true, onUnlink: () => Promise.reject(refused()),
    });
    press(identities, labels.identitiesUnlink);

    for (const screen of [link, devices, identities]) {
      await vi.waitFor(() => {
        client.flush();
        expect(screen.textContent).toContain(wait);
      });
      expect(screen.textContent).not.toContain('rate_limited');
    }
  });
});

describe('AuthRegister proof expiry', () => {
  it('should stay silent for a dropped invitation and explain an expired mailed code', async () => {
    const labels = createFrenchAuthUiLabels();
    const expired = createAuthUiError('transport_error', 'Verify your email before registering a device.', {
      cause: { error: { code: 'email_verification_required' } },
    });
    const createPasskeyRegistrationOptions = vi.fn().mockResolvedValue({ ok: false, error: expired });
    const target = client.mountRegister({
      transport: {
        createPasskeyRegistrationOptions,
        requestEmailCode: vi.fn().mockResolvedValue({ ok: true, value: { delivery: 'email' } }),
        verifyEmailCode: vi.fn().mockResolvedValue({ ok: true, value: { verificationToken: 'mailed-proof' } }),
      },
      labels, skipEmailVerification: true, presetEmail: 'guest@example.com', presetVerificationToken: 'sit_invitation',
      onRegistered: () => undefined,
    });
    const until = (check: () => unknown) => vi.waitFor(() => {
      client.flush();
      expect(check()).toBeTruthy();
    });
    const registerDevice = async () => {
      const find = () => [...target.querySelectorAll('button')]
        .find((button) => button.textContent?.trim() === labels.registerPasskeyButton);
      await until(find);
      find()!.click();
      await until(() => target.querySelector('#auth-ui-register-email'));
    };

    await registerDevice();
    expect(target.textContent).not.toContain(labels.registerErrorCodeExpired);

    target.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await until(() => target.querySelector('#auth-ui-code-5'));
    expect([...target.querySelectorAll('.auth-ui-code-input')].map((input) => input.getAttribute('aria-label')))
      .toEqual(Array.from({ length: 6 }, (_, index) => `Chiffre ${index + 1} sur 6`));
    for (let index = 0; index < 6; index += 1) {
      const input = target.querySelector(`#auth-ui-code-${index}`) as HTMLInputElement;
      input.value = String(index);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    await registerDevice();

    expect(createPasskeyRegistrationOptions).toHaveBeenLastCalledWith(
      expect.objectContaining({ verificationToken: 'mailed-proof' }));
    expect(target.textContent).toContain(labels.registerErrorCodeExpired);
  });
});

describe('OAuthConsent technical details', () => {
  it.each([
    ['French', createFrenchOAuthConsentLabels(), 'https://immo.test/mcp'],
    ['English', createDefaultOAuthConsentLabels(), null],
  ])('should unfold from a focusable button in %s', (_language, labels, resource) => {
    const audience = resource ?? 'https://idp.test/oauth/userinfo';
    const scopes = ['openid', 'offline_access'];
    const target = client.mountConsent({ state: 'state', transport: {}, labels, initialDetails: {
      clientName: 'Immo MCP', redirectUri: 'https://client.test/cb', scopes,
      offline: { issuer: 'https://idp.test', resource, audience, scopes, familyLifetimeDays: 15 },
    } });
    const trigger = [...target.querySelectorAll('button')]
      .find((button) => button.textContent?.trim() === labels.technicalDetailsLabel)!;

    // A native, enabled button in the tab order: browsers open it with Enter and Space.
    trigger.focus();
    expect(document.activeElement).toBe(trigger);
    expect(trigger.type).toBe('button');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(target.textContent).not.toContain(audience);
    trigger.click();
    client.flush();
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    const audienceLabel = resource ? labels.resourceLabel : labels.defaultAudienceLabel;
    for (const text of [labels.issuerLabel, 'https://idp.test', audienceLabel, audience]) {
      expect(target.textContent).toContain(text);
    }
  });
});

describe('IdP login page auto-start wiring', () => {
  it('should pass autoStartPasskey only with a continuation, a ready policy and magic-link off', async () => {
    // apps/auth-idp/web has no unit harness; this pins the wiring condition from the
    // existing auth-ui suite so the condition cannot drift silently.
    const page = await readFile(
      join(root, '../../apps/auth-idp/web/src/routes/auth/login/+page.svelte'),
      'utf8',
    );

    expect(page).toContain('autoStartPasskey={Boolean(oauthContinuation) && policyReady && !magicLinkSignIn}');
  });
});

describe('AuthFederationVerifyEmail', () => {
  const fill = (input: HTMLInputElement, value: string) => {
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const submit = (target: HTMLElement) =>
    target.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

  it('should prove an email with a code and complete the federation challenge', async () => {
    const transport = {
      requestEmailCode: vi.fn().mockResolvedValue({ ok: true, value: { delivery: 'email' } }),
      verifyEmailCode: vi.fn().mockResolvedValue({ ok: true, value: { verificationToken: 'evt_1' } }),
      completeFederationChallenge: vi.fn().mockResolvedValue({ ok: true, value: { location: 'https://app.example/' } }),
    };
    const onCompleted = vi.fn();
    const target = client.mountVerify({ transport, labels: createFrenchAuthUiLabels(), providerLabel: 'Facebook', onCompleted });

    expect(target.textContent).toContain("Facebook n'a pas transmis d'e-mail vérifié");
    fill(target.querySelector('#auth-ui-federation-email') as HTMLInputElement, ' User@Example.com ');
    submit(target);
    await vi.waitFor(() => {
      client.flush();
      expect(target.querySelector('#auth-ui-federation-code')).not.toBeNull();
    });
    fill(target.querySelector('#auth-ui-federation-code') as HTMLInputElement, '123456');
    submit(target);
    await vi.waitFor(() => expect(onCompleted).toHaveBeenCalledWith('https://app.example/'));

    expect(transport.requestEmailCode).toHaveBeenCalledWith({ email: 'user@example.com' });
    expect(transport.verifyEmailCode).toHaveBeenCalledWith({ email: 'user@example.com', code: '123456' });
    expect(transport.completeFederationChallenge).toHaveBeenCalledWith({ email: 'user@example.com', verificationToken: 'evt_1' });
  });
});
