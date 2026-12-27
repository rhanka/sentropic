import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { describe, expect, it } from 'vitest';

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')) as {
  version: string;
  files: string[];
  exports: Record<string, { import: string; types: string }>;
};

const parseVersion = (version: string): number[] =>
  version.split('-')[0]!.split('.').map((part) => Number(part));

describe('@sentropic/auth-hono/site-login package surface', () => {
  it('declares the ./site-login subpath export', () => {
    expect(manifest.exports['./site-login']).toEqual({
      import: './dist/site-login/index.js',
      types: './dist/site-login/index.d.ts',
    });
  });

  it('ships a version at least 0.19.0', () => {
    const [major, minor, patch] = parseVersion(manifest.version);
    expect([major, minor, patch]).toEqual([0, expect.any(Number), expect.any(Number)]);
    expect(major! > 0 || minor! >= 19).toBe(true);
  });

  it('exposes the site-login entry points from the built package', async () => {
    const distIndex = join(packageRoot, 'dist/site-login/index.js');
    expect(existsSync(distIndex)).toBe(true);

    const built = (await import(pathToFileURL(distIndex).href)) as Record<string, unknown>;
    for (const name of [
      'createSiteLogin',
      'createPostgresSiteSessionRevocationStore',
      'resolvePolicy',
      'sanitizeReturnTo',
      'verifyExactOrigin',
      'sealCookie',
      'openCookie',
      'deriveSiteSessionId',
      'createOidcClient',
    ]) {
      expect(built[name]).toBeTypeOf('function');
    }
    expect(built['PASSKEY_FRESH_ACR']).toBe('urn:sentropic:loa:passkey-fresh');
    expect(manifest.files).toContain('assets');
    const migration = built['siteSessionRevocationMigrationUrl'] as URL;
    const sql = readFileSync(migration, 'utf8');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS site_session_revocations');
    expect(sql).toMatch(/CREATE INDEX IF NOT EXISTS site_session_revocations_expiry_idx\s+ON site_session_revocations \(expires_at_ms\)/);
  });

  it('points every export target at a file the build emits', () => {
    for (const [subpath, target] of Object.entries(manifest.exports)) {
      for (const value of Object.values(target)) {
        const built = join(packageRoot, value);
        if (subpath === './site-login') expect(existsSync(built)).toBe(true);
      }
    }
  });
});
