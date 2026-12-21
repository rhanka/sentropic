// Q5 release-receipt OCI tag: shared fixtures for the receipt shape tests
// (a published-image receipt, a library publication evidence row, and the
// passing assess-chain verdict carrying both).
export const sha = 'a'.repeat(40);
export const otherSha = 'b'.repeat(40);
export const digest = (c) => `sha256:${c.repeat(64)}`;

export const published = (kind, overrides = {}) => ({
  schema: 1, kind, ref: `ghcr.io/rhanka/sentropic-${kind}:abc123`,
  image: `ghcr.io/rhanka/sentropic-${kind}@${digest('d')}`,
  sourceSha: sha, runId: '4242',
  configDigest: digest('e'), archiveDigest: digest('f'), digest: digest('d'),
  producer: { job: `build-${kind}-image`, attempt: '1' },
  ...overrides,
});

export const libraryPublication = (name, overrides = {}) => ({
  kind: 'package', name, expected: true, status: 'published', statusSource: 'publisher',
  source: sha, ref: '1.2.3', digest: digest('5'), sha256: '5'.repeat(64), pack: 'candidate',
  ...overrides,
});

export const passingVerdict = () => ({
  ok: true, problems: [], summary: 'release-receipt: PASS',
  evidence: { source: { sha, runId: '4242', attempt: '1', tree: '0'.repeat(40) },
    qualification: { mode: 'in-run' },
    publications: [
      { kind: 'image', name: 'sentropic-api', status: 'published', digest: digest('d') },
      libraryPublication('@sentropic/llm-mesh'),
      libraryPublication('@sentropic/llm-gateway', { status: 'skipped', digest: undefined, ref: undefined }),
    ] },
});

export const baseReceiptArgs = () => ({
  sha, runId: '4242', attempt: '1', tree: '0'.repeat(40),
  verdict: passingVerdict(),
  qualifications: { mode: 'in-run', testedTree: 'false' },
  publications: { api: published('api'), ui: published('ui'), e2e: published('e2e') },
  apiTool: { image: `ghcr.io/rhanka/sentropic-ci-toolbox:tool-${'0'.repeat(64)}`, digest: digest('9') },
});
