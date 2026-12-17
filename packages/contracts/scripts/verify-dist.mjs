import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const dist = await import('../dist/index.js');
const {
  CODE_GIT_N_N1_FIXTURE_DIGEST,
  CODE_GIT_N_N1_NEGOTIATION_FIXTURES,
  CODE_GIT_NAMESPACE_CONTRACT_MANIFEST,
  negotiateNamespaceCapabilities,
  serializeCodeGitNegotiationFixtures,
} = dist;

// The R-C manifest must describe the package actually being built.
assert.equal(
  CODE_GIT_NAMESPACE_CONTRACT_MANIFEST.packageVersion,
  pkg.version,
  'manifest packageVersion drifts from packages/contracts/package.json',
);

// The pinned digest must match the built artifact's own fixtures.
const digest = createHash('sha256').update(serializeCodeGitNegotiationFixtures(), 'utf8').digest('hex');
assert.equal(CODE_GIT_N_N1_FIXTURE_DIGEST, digest, 'pinned fixture digest drifts from fixtures');
assert.equal(CODE_GIT_NAMESPACE_CONTRACT_MANIFEST.fixtureDigest, digest);

// Every public fixture must reproduce its declared outcome from the built dist entry.
for (const fixture of CODE_GIT_N_N1_NEGOTIATION_FIXTURES) {
  const actual = negotiateNamespaceCapabilities(fixture.request);
  for (const [key, value] of Object.entries(fixture.expected)) {
    assert.deepEqual(actual[key], value, `${fixture.id}: ${key}`);
  }
}

// Absence and unknown advertised tokens stay explicit in the built artifact.
assert.deepEqual(
  negotiateNamespaceCapabilities({
    namespace: '/code-git',
    requiredCapabilities: ['code-git.reasons'],
  }),
  {
    ok: false,
    status: 'incompatible',
    reason: 'unsupported_capability',
    namespace: '/code-git',
    contractVersion: CODE_GIT_NAMESPACE_CONTRACT_MANIFEST.codeGitContractVersion,
    unsupportedCapabilities: ['code-git.reasons'],
    message: 'Unsupported capabilities for "/code-git": code-git.reasons.',
  },
);
assert.equal(
  negotiateNamespaceCapabilities({
    namespace: '/code-git',
    advertisedCapabilities: ['bogus.cap'],
  }).reason,
  'unsupported_capability',
);

console.log(`verify-dist OK @sentropic/contracts@${pkg.version} digest=${digest}`);
