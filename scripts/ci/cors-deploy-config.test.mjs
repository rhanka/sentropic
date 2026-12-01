// Exact-origin CORS deploy guard (security fix 30/11, round 2).
// Runs in make test-publishable-manifests (repo-root context): the product UI
// nginx must not add its own wildcard answer beside the API echo, and every
// deployed ConfigMap must carry an explicit exact-origin list (no `*`).
// Lives here — not in api/tests/security — because CI runs the api suites
// with an api-scoped filesystem where ui/ and deploy/ are unreachable.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const readRepoFile = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');

const corsAllowedOriginsValue = (yaml, file) => {
  const match = yaml.match(/^\s*CORS_ALLOWED_ORIGINS:\s*"([^"]*)"/m);
  assert.ok(match, `${file} has no explicit CORS_ALLOWED_ORIGINS key`);
  return match[1];
};

test('ui/nginx sets no Access-Control-Allow-Origin directive (the API echo is the only answer)', () => {
  const conf = readRepoFile('ui/nginx/default.conf');
  for (const line of conf.split('\n')) {
    assert.doesNotMatch(line, /^\s*add_header\s+['"]?Access-Control-Allow-Origin/i);
  }
});

test('ui/nginx contains no wildcard origin header anywhere', () => {
  const conf = readRepoFile('ui/nginx/default.conf');
  for (const line of conf.split('\n')) {
    if (/Access-Control-Allow-Origin/i.test(line)) {
      assert.doesNotMatch(line, /\*/);
    }
  }
});

test('ui/nginx sets no parallel Allow-Methods/Allow-Headers (the API answers preflight)', () => {
  // R3 finding 5: the API echoes the exact origin plus the requested headers
  // on preflight, so a second nginx list would only duplicate (and narrow)
  // that answer. Only Expose-Headers may stay — the API never sets it.
  const conf = readRepoFile('ui/nginx/default.conf');
  for (const line of conf.split('\n')) {
    assert.doesNotMatch(line, /^\s*add_header\s+['"]?Access-Control-Allow-Methods/i);
    assert.doesNotMatch(line, /^\s*add_header\s+['"]?Access-Control-Allow-Headers/i);
  }
});

test('prod api overlay pins the exact prod origins, no wildcard', () => {
  const file = 'deploy/k8s/overlays/prod/patch-api-config.yaml';
  const value = corsAllowedOriginsValue(readRepoFile(file), file);
  assert.doesNotMatch(value, /\*/);
  assert.deepEqual(
    value.split(',').map((o) => o.trim()).sort(),
    ['https://sentropic.sent-tech.ca', 'https://auth.sent-tech.ca', 'https://design-system.sent-tech.ca'].sort(),
  );
});

test('preprod api overlay pins the explicit preprod pair, no wildcard', () => {
  const file = 'deploy/k8s/overlays/preprod/patch-api-config.yaml';
  const value = corsAllowedOriginsValue(readRepoFile(file), file);
  assert.doesNotMatch(value, /\*/);
  const idpFile = 'deploy/k8s/overlays/preprod/patch-auth-idp-config.yaml';
  const idpValue = corsAllowedOriginsValue(readRepoFile(idpFile), idpFile);
  assert.equal(value, idpValue);
});

test('IdP base and preprod overlay stay exact-origin, no wildcard', () => {
  for (const file of ['deploy/k8s/base/35-auth-idp.yaml', 'deploy/k8s/overlays/preprod/patch-auth-idp-config.yaml']) {
    const value = corsAllowedOriginsValue(readRepoFile(file), file);
    assert.doesNotMatch(value, /\*/);
    for (const origin of value.split(',').map((o) => o.trim())) {
      assert.match(origin, /^https:\/\/[a-z0-9.-]+$/);
    }
  }
});
