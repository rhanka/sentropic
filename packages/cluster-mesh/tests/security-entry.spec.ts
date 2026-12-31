import { readdirSync, readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import * as security from '../src/security/index.js';
import type { NextSuspension, SecurityState } from '../src/security/index.js';

const read = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

it('publishes the security entry with its types and its table file', () => {
  const manifest = JSON.parse(read('package.json')) as { files: string[]; exports: Record<string, unknown> };
  expect(manifest.exports['./security']).toEqual({ types: './dist/security/index.d.ts', import: './dist/security/index.js' });
  expect(manifest.files).toContain('assets/storage');
  expect(Object.keys(security).sort()).toEqual([
    'SecuritySettingsError', 'SecurityUnavailableError', 'createMemorySecurityStore', 'createPostgresSecurityStore', 'createSecurity',
    'matchSecretRule', 'refusalMessage', 'resolveSecuritySettings', 'suspensionOf',
  ]);
});

it('imports only its own files, the package guard and the secret patterns', () => {
  const imported = readdirSync(new URL('../src/security/', import.meta.url)).flatMap((file) =>
    [...read(`src/security/${file}`).matchAll(/(?:from|import) '([^']+)'/g)].map(([, path]) => path!));
  expect([...new Set(imported)].filter((path) => !path.startsWith('./')).sort())
    .toEqual(['../modules/topology-guard.js', '../shared/secret-text.js']);
});

it('exposes account state through the published entry', async () => {
  const store = security.createMemorySecurityStore();
  const settings = security.resolveSecuritySettings(undefined, {});
  const next: NextSuspension = { minutes: 5 };
  const account: SecurityState = await security.createSecurity({ app: 'pages', settings, store }).state('alice');
  expect(account.next).toEqual(next);
});

it('tells the assistant when to stop and how a person can manage access', () => {
  const response = security.refusalMessage({
    code: 'rate_limited', reasons: [], retryAt: '2026-12-29T10:01:00Z', retryAfterSeconds: 60,
    limit: { action: 'open', uses: 30, per: 'hour' },
  }, { managementUrl: 'https://pages.example/manage', contact: 'Support' });
  expect(response).toMatch(/^Stop\./);
  expect(response).toContain('30 uses per hour');
  expect(response).toContain('Wait until 2026-12-29T10:01:00Z');
  expect(response).toContain('Do not switch tools or accounts');
  expect(response).toContain('https://pages.example/manage');
  expect(response).toContain('Support');

  expect(security.refusalMessage({ code: 'administrator_required', reasons: [{ code: 'collects' }], retryAt: null, retryAfterSeconds: null }))
    .toContain('Wait for an administrator');
  expect(security.refusalMessage({ code: 'protection_unavailable', reasons: [], retryAt: null, retryAfterSeconds: 5 }))
    .toContain('Wait at least 5 seconds');
});
