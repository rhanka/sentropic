import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  computeNormalizedDocumentHash,
  computeWet2TextHash,
  evaluateWet2ContractReceipt,
  extractWet2Section,
  OBSOLETE_PG9_PAGES_SPEC_HASH,
  PINNED_R17_WET2_TEXT_HASH,
  REMOTE_SPEC_REVISION,
  REQUIRED_R17_CLAUSES,
  REQUIRED_RX_BASELINE_IDS,
  RM0_REPO_BASELINE_RECEIPT,
  SUPERSEDED_WET2_TEXT_HASHES,
  WET2_CONTRACT_VERSION,
  type Wet2CountersignatureReceipt,
} from '../../src/remote/contract-receipt.js';

const R17_SPEC_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../fixtures/remote-spec-r17-section6.md',
);
const LIVE_SPEC_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../../spec/SPEC_EVOL_REMOTE_FASTLANE.md',
);
const R17_SPEC_MARKDOWN = readFileSync(R17_SPEC_PATH, 'utf8');
const LIVE_SPEC_MARKDOWN = readFileSync(LIVE_SPEC_PATH, 'utf8');

function makeSyntheticValidReceipt(overrides: Partial<Wet2CountersignatureReceipt> = {}): Wet2CountersignatureReceipt {
  return {
    contractVersion: WET2_CONTRACT_VERSION,
    remoteSpecRevision: REMOTE_SPEC_REVISION,
    wet2TextHash: PINNED_R17_WET2_TEXT_HASH,
    pagesSpecRevision: 'r21-synthetic-fixture',
    pagesSpecHash: 'a'.repeat(64),
    pagesCountersigned: true,
    pagesCountersignedBy: 'pages-conductor-fixture',
    acceptedClauses: [...REQUIRED_R17_CLAUSES],
    rxBaselineIds: [...REQUIRED_RX_BASELINE_IDS],
    trackRecordId: '01FIXTURETRACKRECORD000000',
    ...overrides,
  };
}

describe('RM-0 (g) contract baseline: WET-2.2 r17 canonical hash and pages receipt evaluator', () => {
  it('computes the canonical LF-normalized SHA-256 of r17 §6 from ## 6. up to the byte before ## 7.', () => {
    const slice = extractWet2Section(R17_SPEC_MARKDOWN);
    expect(slice.startsWith('## 6. ')).toBe(true);
    expect(slice).not.toContain('\r');
    expect(slice).not.toContain('## 7.');
    expect(Buffer.byteLength(slice, 'utf8')).toBe(77_602);

    const frozenHash = computeWet2TextHash(R17_SPEC_MARKDOWN);
    expect(frozenHash).toBe(PINNED_R17_WET2_TEXT_HASH);

    const crlfSpec = R17_SPEC_MARKDOWN.replaceAll('\n', '\r\n');
    expect(computeWet2TextHash(crlfSpec)).toBe(PINNED_R17_WET2_TEXT_HASH);
  });

  it('live spec r17 §6 hashes to the same pinned 54d975b1… text as the frozen fixture', () => {
    expect(computeWet2TextHash(LIVE_SPEC_MARKDOWN)).toBe(PINNED_R17_WET2_TEXT_HASH);
    expect(extractWet2Section(LIVE_SPEC_MARKDOWN)).toBe(extractWet2Section(R17_SPEC_MARKDOWN));
  });

  it('names WET-2.2 / r17 and refuses every superseded §6 text hash', () => {
    expect(WET2_CONTRACT_VERSION).toBe('WET-2.2');
    expect(REMOTE_SPEC_REVISION).toBe('r17');
    expect(SUPERSEDED_WET2_TEXT_HASHES['WET-2.1/r11'])
      .toBe('b3c8a8fa7f3eff0c7066d0618c6d4fae1ce7f018e4ce58439e0598f23975035c');
    const staleHashes = Object.values(SUPERSEDED_WET2_TEXT_HASHES);
    expect(staleHashes.some((hash) => hash.startsWith('845c45bd'))).toBe(true);
    expect(staleHashes.some((hash) => hash.startsWith('35062e20'))).toBe(true);
    expect(staleHashes.some((hash) => hash.startsWith('ce2eaa14'))).toBe(true);
    for (const staleHash of staleHashes) expect(staleHash).not.toBe(PINNED_R17_WET2_TEXT_HASH);
  });

  it('refuses an unsigned or missing pages receipt', () => {
    expect(evaluateWet2ContractReceipt(null, R17_SPEC_MARKDOWN)).toMatchObject({
      ok: false,
      code: 'missing_receipt',
    });
    expect(evaluateWet2ContractReceipt(
      makeSyntheticValidReceipt({ pagesCountersigned: false, pagesCountersignedBy: null, pagesSpecHash: null }),
      R17_SPEC_MARKDOWN,
    )).toMatchObject({
      ok: false,
      code: 'missing_pages_countersignature',
    });
  });

  it('refuses stale WET-2.1 / r11, missing clause acceptance, missing RX baseline, or missing Track id', () => {
    expect(evaluateWet2ContractReceipt(
      makeSyntheticValidReceipt({ contractVersion: 'WET-2.1', remoteSpecRevision: 'r11' }),
      R17_SPEC_MARKDOWN,
    )).toMatchObject({ ok: false, code: 'stale_contract_version' });

    expect(evaluateWet2ContractReceipt(
      makeSyntheticValidReceipt({ acceptedClauses: ['clause-1'] }),
      R17_SPEC_MARKDOWN,
    )).toMatchObject({ ok: false, code: 'missing_r17_clause_acceptance' });

    expect(evaluateWet2ContractReceipt(
      makeSyntheticValidReceipt({ rxBaselineIds: ['RX-W1', 'RX-W2'] }),
      R17_SPEC_MARKDOWN,
    )).toMatchObject({ ok: false, code: 'missing_rx_baseline' });

    expect(evaluateWet2ContractReceipt(
      makeSyntheticValidReceipt({ trackRecordId: null }),
      R17_SPEC_MARKDOWN,
    )).toMatchObject({ ok: false, code: 'missing_track_record' });
  });

  it('refuses a matching receipt and the unsigned baseline when §6 text is amended by even one byte', () => {
    const amendedSpec = R17_SPEC_MARKDOWN.replace('`tenantId = sentropic`', '`tenantId = sentropic` ');
    expect(computeWet2TextHash(amendedSpec)).not.toBe(PINNED_R17_WET2_TEXT_HASH);
    expect(evaluateWet2ContractReceipt(makeSyntheticValidReceipt(), amendedSpec)).toMatchObject({
      ok: false,
      code: 'wet2_hash_mismatch',
    });
    expect(evaluateWet2ContractReceipt(RM0_REPO_BASELINE_RECEIPT, amendedSpec)).toMatchObject({
      ok: false,
      code: 'wet2_hash_mismatch',
    });
  });

  it('refuses pre-r21 pages revisions and copied wet2 hashes, and one-byte pages document drift', () => {
    expect(evaluateWet2ContractReceipt(
      makeSyntheticValidReceipt({ pagesSpecRevision: 'r9' }),
      R17_SPEC_MARKDOWN,
    )).toMatchObject({ ok: false, code: 'stale_contract_version' });
    expect(evaluateWet2ContractReceipt(
      makeSyntheticValidReceipt({ pagesSpecHash: OBSOLETE_PG9_PAGES_SPEC_HASH }),
      R17_SPEC_MARKDOWN,
    )).toMatchObject({ ok: false, code: 'stale_contract_version' });
    expect(evaluateWet2ContractReceipt(
      makeSyntheticValidReceipt({ pagesSpecHash: PINNED_R17_WET2_TEXT_HASH }),
      R17_SPEC_MARKDOWN,
    )).toMatchObject({ ok: false, code: 'stale_contract_version' });

    const livePagesFixture = '# Pages Plan r21\n\nCites WET-2.2 clauses 1-27, §6.9 and §7.2.\n';
    const pagesHash = computeNormalizedDocumentHash(livePagesFixture);
    const matchingReceipt = makeSyntheticValidReceipt({ pagesSpecRevision: 'r21', pagesSpecHash: pagesHash });
    expect(evaluateWet2ContractReceipt(matchingReceipt, R17_SPEC_MARKDOWN, livePagesFixture)).toEqual({
      ok: true,
      contractVersion: 'WET-2.2',
      wet2TextHash: PINNED_R17_WET2_TEXT_HASH,
      pagesSpecHash: pagesHash,
    });
    expect(
      evaluateWet2ContractReceipt(matchingReceipt, R17_SPEC_MARKDOWN, `${livePagesFixture} `),
    ).toMatchObject({ ok: false, code: 'pages_hash_mismatch' });
  });

  it('accepts a complete synthetic receipt only when version, hash, clauses, RX baseline and Track id all match', () => {
    expect(evaluateWet2ContractReceipt(makeSyntheticValidReceipt(), R17_SPEC_MARKDOWN)).toEqual({
      ok: true,
      contractVersion: 'WET-2.2',
      wet2TextHash: PINNED_R17_WET2_TEXT_HASH,
      pagesSpecHash: 'a'.repeat(64),
    });
  });

  it('RM-0 (g) r17 baseline: pins the live hash and fails closed until pages r21 countersigns it', () => {
    expect(RM0_REPO_BASELINE_RECEIPT.contractVersion).toBe('WET-2.2');
    expect(RM0_REPO_BASELINE_RECEIPT.remoteSpecRevision).toBe('r17');
    expect(RM0_REPO_BASELINE_RECEIPT.wet2TextHash).toBe(PINNED_R17_WET2_TEXT_HASH);
    expect(RM0_REPO_BASELINE_RECEIPT.pagesCountersigned).toBe(false);
    expect(RM0_REPO_BASELINE_RECEIPT.rxBaselineIds).toEqual([...REQUIRED_RX_BASELINE_IDS]);
    expect(evaluateWet2ContractReceipt(RM0_REPO_BASELINE_RECEIPT, LIVE_SPEC_MARKDOWN)).toMatchObject({
      ok: false,
      code: 'missing_pages_countersignature',
      liveWet2TextHash: PINNED_R17_WET2_TEXT_HASH,
    });
  });
});
