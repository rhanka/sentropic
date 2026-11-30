import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

// Round-2 of the exact-origin CORS fix (security fix 30/11): the product
// chain must not add its own wildcard answer beside the API echo, and every
// deployed ConfigMap must carry an explicit exact-origin list (no `*`).
// Pure static-config test: no DB, no server.
const repoRoot = new URL('../../../', import.meta.url);

function readRepoFile(rel: string): string {
  return readFileSync(new URL(rel, repoRoot), 'utf8');
}

function corsAllowedOriginsValue(yaml: string, file: string): string {
  const match = yaml.match(/^\s*CORS_ALLOWED_ORIGINS:\s*"([^"]*)"/m);
  if (!match) throw new Error(`${file} has no explicit CORS_ALLOWED_ORIGINS key`);
  return match[1];
}

describe('No wildcard CORS survives the product chain', () => {
  it('ui/nginx sets no Access-Control-Allow-Origin directive (the API echo is the only answer)', () => {
    const conf = readRepoFile('ui/nginx/default.conf');
    for (const line of conf.split('\n')) {
      expect(line).not.toMatch(/^\s*add_header\s+['"]?Access-Control-Allow-Origin/i);
    }
  });

  it('ui/nginx contains no wildcard origin header anywhere', () => {
    const conf = readRepoFile('ui/nginx/default.conf');
    for (const line of conf.split('\n')) {
      if (/Access-Control-Allow-Origin/i.test(line)) {
        expect(line).not.toContain('*');
      }
    }
  });

  const prodOrigins = [
    'https://sentropic.sent-tech.ca',
    'https://auth.sent-tech.ca',
    'https://design-system.sent-tech.ca',
  ];

  it('prod api overlay pins the exact prod origins, no wildcard', () => {
    const file = 'deploy/k8s/overlays/prod/patch-api-config.yaml';
    const value = corsAllowedOriginsValue(readRepoFile(file), file);
    expect(value).not.toContain('*');
    expect(value.split(',').map((o) => o.trim()).sort()).toEqual([...prodOrigins].sort());
  });

  it('preprod api overlay pins the explicit preprod pair, no wildcard', () => {
    const file = 'deploy/k8s/overlays/preprod/patch-api-config.yaml';
    const value = corsAllowedOriginsValue(readRepoFile(file), file);
    expect(value).not.toContain('*');
    const idpFile = 'deploy/k8s/overlays/preprod/patch-auth-idp-config.yaml';
    const idpValue = corsAllowedOriginsValue(readRepoFile(idpFile), idpFile);
    expect(value).toBe(idpValue);
  });

  it('IdP base and preprod overlay stay exact-origin, no wildcard', () => {
    for (const file of [
      'deploy/k8s/base/35-auth-idp.yaml',
      'deploy/k8s/overlays/preprod/patch-auth-idp-config.yaml',
    ]) {
      const value = corsAllowedOriginsValue(readRepoFile(file), file);
      expect(value).not.toContain('*');
      for (const origin of value.split(',').map((o) => o.trim())) {
        expect(origin).toMatch(/^https:\/\/[a-z0-9.-]+$/);
      }
    }
  });
});
