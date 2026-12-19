import { readFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { build } from 'esbuild';
import { compile } from 'svelte/compiler';

import { createFrenchAuthUiLabels } from '../src/labels.js';

const root = fileURLToPath(new URL('..', import.meta.url));
type Mounted = { mount: (props: Record<string, unknown>) => HTMLElement; flush: () => void };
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
        export const mountLogin = props => {
          const target = document.createElement('div');
          document.body.append(target);
          mount(AuthLogin, { target, props });
          flushSync();
          return target;
        };
        export const flush = () => flushSync();`,
      resolveDir: root,
    },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'esm',
    conditions: ['svelte', 'browser'],
    plugins: [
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
  return { mount: mod.mountLogin, flush: mod.flush };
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
