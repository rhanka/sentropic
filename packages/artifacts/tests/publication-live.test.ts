import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { candidateDigest } from '../src/live-host/candidate.js';
import { signReceipt, type HandoffReceipt } from '../src/live-host/handoff.js';
import type { KeyResolver, SigningKey } from '../src/live-host/keys.js';
import { completionRecheck, publicationRecheck, RECHECK_REFUSALS, type HostRecheckView } from '../src/live-host/recheck.js';
import { ArtifactOperationError } from '../src/server/failures.js';
import { automaticPublicationDelegated, createGitRepositoryRegistry } from '../src/server/git-registry.js';
import { admitLocalCandidate, automaticPublicationEligible, publicationRefusal, recheckRefusalOf, sealLocalCompletion, signLocalReceipt,
  verifyLocalCompletion, verifyLocalReceipt, verifyStoredReceipt, type IsolateProvenance, type LocalCompletionInput,
  type LocalPublicationReceipt, type ReceiptIndexRow } from '../src/server/publication-live.js';

const NOW = 1_800_000_000_000;
const pair = (kid: string) => { const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const signer: SigningKey = { kid, key: privateKey }; const keys: KeyResolver = id => id === kid ? publicKey : undefined; return { signer, keys }; };
const executor = pair('executor-1'); const host = pair('receipt-1'); const archive = pair('immo-1');
const provenance: IsolateProvenance = { profile: 'isolate.test.v1', recipeKeys: ['a'.repeat(64), 'b'.repeat(64)], mirrorManifestDigest: 'c'.repeat(64),
  compilerBundleDigest: 'd'.repeat(64), policyRevision: 'policy.v1', descriptorDigest: 'e'.repeat(64) };
const policy = { profiles: ['isolate.test.v1'], mirrorManifestDigests: ['c'.repeat(64)], compilerBundleDigests: ['d'.repeat(64)], policyRevisions: ['policy.v1'] };
const files = [{ path: 'index.html', bytes: Buffer.from('<!doctype html>') }];
const input: LocalCompletionInput = { scopeId: 'scope', artifactId: 'artifact', jobId: 'job', kind: 'explicit', runId: 'run', attempt: 1, generation: 1,
  commitSha: '1'.repeat(40), treeSha: '2'.repeat(40), provenance, candidateDigest: candidateDigest(files), expectedReleaseId: null };
const verify = (completion: ReturnType<typeof sealLocalCompletion>, admitted = policy, scopeId = 'scope') =>
  verifyLocalCompletion(completion, { scopeId, keys: executor.keys, provenance: admitted });
const thrown = (run: () => unknown) => { try { run(); } catch (error) { return error as { code?: string; reason?: string }; } throw new Error('expected a refusal'); };

describe('local completion', () => {
  it('cmf3r_provenance_replay: admits only authentic, complete and currently admitted provenance', () => {
    const completion = sealLocalCompletion(input, executor.signer, NOW);
    expect(verify(completion)).toEqual(completion.claims);
    expect(verify(JSON.parse(JSON.stringify(completion)))).toEqual(completion.claims);
    expect(thrown(() => verify(completion, policy, 'another'))).toMatchObject({ code: 'handoff_mismatch', reason: 'scope_mismatch' });
    expect(thrown(() => verify(sealLocalCompletion(input, pair('executor-1').signer, NOW)))).toMatchObject({ code: 'handoff_unauthenticated' });
    expect(thrown(() => verify({ ...completion, claims: { ...completion.claims, generation: 2 } }))).toMatchObject({ code: 'handoff_unauthenticated' });
    for (const value of [undefined, null, {}, { claims: null }, { claims: completion.claims }]) {
      expect(thrown(() => verify(value as never))).toMatchObject({ code: 'handoff_unauthenticated' });
    }
    // An empty policy admits nothing, and each of its four lists is exact.
    for (const field of ['profiles', 'mirrorManifestDigests', 'compilerBundleDigests', 'policyRevisions'] as const) {
      expect(thrown(() => verify(completion, { ...policy, [field]: [] }))).toMatchObject({ code: 'handoff_evidence_missing' });
    }
    const { descriptorDigest: _missing, ...partial } = provenance;
    for (const shape of [partial, { ...provenance, builderImageDigest: 'sha256:0' }, { ...provenance, recipeKeys: [] },
      { ...provenance, recipeKeys: ['a'.repeat(64), 'a'.repeat(64)] }, { ...provenance, descriptorDigest: 'E'.repeat(64) }]) {
      expect(thrown(() => verify(sealLocalCompletion({ ...input, provenance: shape as IsolateProvenance }, executor.signer, NOW))))
        .toMatchObject({ code: 'handoff_evidence_missing' });
    }
    for (const bad of [{ attempt: 0 }, { generation: 0 }, { kind: 'other' }, { expectedReleaseId: '' }, { candidateDigest: 'short' }, { commitSha: '' }]) {
      expect(thrown(() => verify(sealLocalCompletion({ ...input, ...bad } as LocalCompletionInput, executor.signer, NOW))))
        .toMatchObject({ code: 'handoff_evidence_missing' });
    }
  });
  it('keeps one nonce per attempt and result, and bounds the first admission', () => {
    const nonce = (change: Partial<LocalCompletionInput> = {}, now = NOW, signer = executor.signer) =>
      sealLocalCompletion({ ...input, ...change }, signer, now).claims.nonce;
    expect(nonce({}, NOW + 5_000)).toBe(nonce());
    expect(nonce({}, NOW, pair('executor-2').signer)).toBe(nonce());
    for (const change of [{ attempt: 2 }, { runId: 'other' }, { generation: 2 }, { candidateDigest: 'f'.repeat(64) }, { treeSha: '3'.repeat(40) },
      { provenance: { ...provenance, recipeKeys: ['a'.repeat(64)] } }, { kind: 'idle' as const }, { expectedReleaseId: 'release' }]) {
      expect(nonce(change), Object.keys(change)[0]).not.toBe(nonce());
    }
    const { claims } = sealLocalCompletion(input, executor.signer, NOW);
    expect(() => admitLocalCandidate(claims, files, NOW + 599_999)).not.toThrow();
    expect(thrown(() => admitLocalCandidate(claims, files, NOW + 600_000))).toMatchObject({ code: 'handoff_expired' });
    // The window opens at the seal: a future-dated completion would stay admissible for longer than its lifetime.
    expect(() => admitLocalCandidate(claims, files, NOW)).not.toThrow();
    expect(thrown(() => admitLocalCandidate(claims, files, NOW - 1))).toMatchObject({ code: 'handoff_expired' });
    expect(thrown(() => admitLocalCandidate({ ...claims, expiresAt: claims.expiresAt + 1 }, files, NOW))).toMatchObject({ code: 'handoff_expired' });
    expect(thrown(() => admitLocalCandidate(claims, [{ path: 'index.html', bytes: Buffer.from('other') }], NOW))).toMatchObject({ code: 'candidate_bytes_mismatch' });
  });
});

describe('receipt ledger', () => {
  const index: ReceiptIndexRow = { storageScopeId: 'scope', receiptId: 'receipt', releaseId: 'release', artifactId: 'artifact',
    commitSha: '1'.repeat(40), treeSha: '2'.repeat(40), manifestDigest: 'manifest',
    candidateDigest: 'candidate', jobId: 'job', buildRunId: 'run', attempt: 1 };
  const keys = { local: host.keys, archive: archive.keys };
  const local = (): LocalPublicationReceipt => signLocalReceipt({ receiptId: 'receipt', nonce: 'nonce', scopeId: 'scope', artifactId: 'artifact', jobId: 'job',
    runId: 'run', attempt: 1, generation: 1, releaseId: 'release', commitSha: '1'.repeat(40), treeSha: '2'.repeat(40), manifestDigest: 'manifest',
    candidateDigest: 'candidate', provenance, observedHeadSha: '1'.repeat(40), publishedAt: new Date(NOW).toISOString() }, host.signer);
  /** Byte-compatible with the receipts the former application host signed. */
  const historical = (change: Partial<HandoffReceipt> = {}) => signReceipt({ v: 1, kid: archive.signer.kid, nonce: 'nonce', scopeId: 'scope', artifactId: 'artifact',
    jobId: 'job', runId: 'run', attempt: 1, commitSha: '1'.repeat(40), candidateDigest: 'candidate', releaseId: 'release', manifestDigest: 'manifest',
    committedAt: NOW, ...change }, archive.signer);

  it('cmf3r_provenance_replay: verifies local and historical receipts, each under its own keys', () => {
    expect(() => verifyStoredReceipt({ origin: 'local', receipt: local() }, index, keys)).not.toThrow();
    expect(() => verifyStoredReceipt({ origin: 'd0-immo-archive', receipt: historical() }, index, keys)).not.toThrow();
    expect(() => verifyLocalReceipt(JSON.parse(JSON.stringify(local())), host.keys)).not.toThrow();
    const refused = [
      () => verifyStoredReceipt({ origin: 'local', receipt: local() }, index, { ...keys, local: archive.keys }),
      () => verifyStoredReceipt({ origin: 'd0-immo-archive', receipt: historical() }, index, { ...keys, archive: host.keys }),
      // An archive signature never authenticates a local receipt, nor the reverse.
      () => verifyStoredReceipt({ origin: 'local', receipt: historical() as never }, index, { local: archive.keys, archive: archive.keys }),
      () => verifyStoredReceipt({ origin: 'd0-immo-archive', receipt: local() as never }, index, { local: host.keys, archive: host.keys }),
      () => verifyStoredReceipt({ origin: 'unknown', receipt: local() } as never, index, keys),
      () => verifyStoredReceipt({ origin: 'd0-immo-archive', receipt: { ...historical(), releaseId: 'forged' } }, index, keys),
      () => verifyLocalReceipt({ ...local(), provenance: { ...provenance, profile: 'forged' } }, host.keys),
    ];
    for (const run of refused) expect(thrown(run)).toMatchObject({ code: 'receipt_invalid' });
    // Authentic, but about another row of the release index.
    for (const change of [{ releaseId: 'x' }, { artifactId: 'x' }, { commitSha: 'x' }, { manifestDigest: 'x' }, { candidateDigest: 'x' }, { jobId: 'x' },
      { buildRunId: 'x' }, { attempt: 2 }, { storageScopeId: 'x' }]) {
      expect(thrown(() => verifyStoredReceipt({ origin: 'local', receipt: local() }, { ...index, ...change }, keys))).toMatchObject({ code: 'receipt_invalid' });
      expect(thrown(() => verifyStoredReceipt({ origin: 'd0-immo-archive', receipt: historical() }, { ...index, ...change }, keys))).toMatchObject({ code: 'receipt_invalid' });
    }
    // A local receipt also signs its own ledger identity and its tree. The historical format has neither, and stays readable.
    for (const change of [{ receiptId: 'x' }, { treeSha: 'x' }, { treeSha: undefined }]) {
      expect(thrown(() => verifyStoredReceipt({ origin: 'local', receipt: local() }, { ...index, ...change }, keys))).toMatchObject({ code: 'receipt_invalid' });
      expect(() => verifyStoredReceipt({ origin: 'd0-immo-archive', receipt: historical() }, { ...index, ...change }, keys)).not.toThrow();
    }
  });
});

describe('publication rechecks', () => {
  const view: HostRecheckView = { scopeId: 'scope', killSwitch: false, imageAllowlist: [], currentReleaseId: null, headReachable: true,
    binding: { artifactId: 'artifact', state: 'build_pending', generation: 1, executor: 'sandbox', autoPublish: true, pendingJobId: 'job', pendingCommitSha: '1'.repeat(40), ownerId: 'alice' },
    job: { jobId: 'job', state: 'building', bindingGeneration: 1, commitSha: '1'.repeat(40), expectedCurrentReleaseId: null, fence: { runId: 'run', attempt: 1 } },
    policy: { ownerAuthorized: true, automaticAuthorized: true, automaticEligible: true } };
  it('shares the recheck order between a builder image handoff and an isolate completion', () => {
    expect(completionRecheck(view, input)).toBeNull();
    expect(publicationRecheck(view, { ...input, tuple: { builderImageDigest: 'sha256:x' } } as never)).toBe('image_not_allowed');
    expect(publicationRecheck({ ...view, imageAllowlist: ['sha256:x'] }, { ...input, tuple: { builderImageDigest: 'sha256:x' } } as never)).toBeNull();
    expect(completionRecheck({ ...view, killSwitch: true, currentReleaseId: 'other' }, { ...input, generation: 2 })).toBe('publication_paused');
    expect(completionRecheck({ ...view, currentReleaseId: 'other' }, input)).toBe('release_conflict');
  });
  it('maps every refusal to a typed error that keeps its reason', () => {
    for (const reason of RECHECK_REFUSALS) {
      const error = publicationRefusal(reason);
      expect(error).toBeInstanceOf(ArtifactOperationError);
      expect(recheckRefusalOf(new Error('wrapped', { cause: error }))).toBe(reason);
    }
    expect(recheckRefusalOf(new Error('untyped'))).toBeUndefined();
  });
  it('admits an automatic publication only for new verified progress or the initial branch', () => {
    const progress = { latestVerifiedHeadSha: 'B', progressSeq: 2, publicationBaselineSeq: 1 };
    const eligible = (change: object, next: object = {}) => automaticPublicationEligible({ ...progress, ...next },
      { commitSha: 'B', servedCommitSha: 'A', initial: false, ...change });
    expect(eligible({})).toBe(true);
    expect(eligible({ commitSha: 'A', servedCommitSha: null })).toBe(false);
    expect(eligible({ servedCommitSha: 'B' })).toBe(false);
    // The explicit ancestor stays served: the baseline already covers head B.
    expect(eligible({}, { publicationBaselineSeq: 2 })).toBe(false);
    expect(eligible({ initial: true, servedCommitSha: null }, { publicationBaselineSeq: 2 })).toBe(true);
  });
  it('delegates automatic publication per channel and designated publisher', async () => {
    const delegated = async (delegatedPublication: 'none' | 'personal-only' | 'designated-shared' | undefined, channel: string, principalId = 'alice') => {
      const registry = createGitRepositoryRegistry([{ repoId: 'repo', storageScopeId: 'scope', forge: 'github-app', locator: 'o/r', installationRef: 'ref',
        webhookSecretRef: 'none', branchPrefix: 'artifact/', allowedSubPaths: [''], codePolicyRef: 'code',
        publicationPolicy: { ...(delegatedPublication ? { delegatedPublication } : {}),
          sharedPublishers: [{ branch: 'artifact/shared', principalIds: ['alice'], designationRef: 'ref' }] } }]);
      return automaticPublicationDelegated(await registry.get('scope', 'repo'), { branch: 'artifact/shared', channel, principalId });
    };
    expect(await delegated(undefined, 'personal')).toBe(false);
    expect(await delegated('personal-only', 'personal')).toBe(true);
    expect(await delegated('personal-only', 'shared')).toBe(false);
    expect(await delegated('designated-shared', 'shared')).toBe(true);
    expect(await delegated('designated-shared', 'shared', 'bob')).toBe(false);
    expect(automaticPublicationDelegated(undefined, { branch: 'artifact/shared', channel: 'personal', principalId: 'alice' })).toBe(false);
  });
});
