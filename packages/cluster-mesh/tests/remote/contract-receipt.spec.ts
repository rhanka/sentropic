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
  PINNED_R11_WET2_TEXT_HASH,
  REMOTE_SPEC_REVISION,
  REQUIRED_WET21_CLAUSES,
  RM0_REPO_BASELINE_RECEIPT,
  WET2_CONTRACT_VERSION,
  type Wet2CountersignatureReceipt,
} from '../../src/remote/contract-receipt.js';

const R11_SPEC_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../fixtures/remote-spec-r11-section6.md',
);
const LIVE_SPEC_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../../spec/SPEC_EVOL_REMOTE_FASTLANE.md',
);
// WET-2.1 was countersigned against spec r11 §6. Spec r16 moved §6 to WET-2.2, so the
// WET-2.1 evaluator is exercised against the frozen r11 §6 bytes, and the live spec must refuse it.
const R11_SPEC_MARKDOWN = readFileSync(R11_SPEC_PATH, 'utf8');
const LIVE_SPEC_MARKDOWN = readFileSync(LIVE_SPEC_PATH, 'utf8');

function makeSyntheticValidReceipt(overrides: Partial<Wet2CountersignatureReceipt> = {}): Wet2CountersignatureReceipt {
  return {
    contractVersion: WET2_CONTRACT_VERSION,
    remoteSpecRevision: REMOTE_SPEC_REVISION,
    wet2TextHash: PINNED_R11_WET2_TEXT_HASH,
    pagesSpecRevision: 'r11-synthetic-fixture',
    pagesSpecHash: 'a'.repeat(64),
    pagesCountersigned: true,
    pagesCountersignedBy: 'pages-conductor-fixture',
    acceptedClauses: [...REQUIRED_WET21_CLAUSES],
    trackRecordId: '01FIXTURETRACKRECORD000000',
    ...overrides,
  };
}

describe('RM-0 (g) contract baseline: WET-2.1 canonical hash and pages receipt evaluator', () => {
  it('computes the canonical LF-normalized SHA-256 of §6 from ## 6. up to the byte before ## 7.', () => {
    const slice = extractWet2Section(R11_SPEC_MARKDOWN);
    expect(slice.startsWith('## 6. ')).toBe(true);
    expect(slice).not.toContain('\r');
    expect(slice).not.toContain('## 7.');

    const liveHash = computeWet2TextHash(R11_SPEC_MARKDOWN);
    expect(liveHash).toBe(PINNED_R11_WET2_TEXT_HASH);

    const crlfSpec = R11_SPEC_MARKDOWN.replaceAll('\n', '\r\n');
    expect(computeWet2TextHash(crlfSpec)).toBe(PINNED_R11_WET2_TEXT_HASH);
  });

  it('refuses an unsigned or missing pages receipt', () => {
    expect(evaluateWet2ContractReceipt(null, R11_SPEC_MARKDOWN)).toMatchObject({
      ok: false,
      code: 'missing_receipt',
    });
    expect(evaluateWet2ContractReceipt(
      makeSyntheticValidReceipt({ pagesCountersigned: false, pagesCountersignedBy: null, pagesSpecHash: null }),
      R11_SPEC_MARKDOWN,
    )).toMatchObject({
      ok: false,
      code: 'missing_pages_countersignature',
    });
  });

  it('refuses a stale pages receipt targeting pre-r11 WET-2, missing WET-2.1 clause acceptance, or missing Track id', () => {
    expect(evaluateWet2ContractReceipt(
      makeSyntheticValidReceipt({ contractVersion: 'WET-2', remoteSpecRevision: 'r9' }),
      R11_SPEC_MARKDOWN,
    )).toMatchObject({
      ok: false,
      code: 'stale_contract_version',
    });

    expect(evaluateWet2ContractReceipt(
      makeSyntheticValidReceipt({ acceptedClauses: ['clause-18-state-sync-quota'] }),
      R11_SPEC_MARKDOWN,
    )).toMatchObject({
      ok: false,
      code: 'missing_wet21_clause_acceptance',
    });

    expect(evaluateWet2ContractReceipt(
      makeSyntheticValidReceipt({ trackRecordId: null }),
      R11_SPEC_MARKDOWN,
    )).toMatchObject({
      ok: false,
      code: 'missing_track_record',
    });
  });

  it('refuses a previously matching receipt and the unsigned baseline when §6 text is amended by even one byte', () => {
    const amendedSpec = R11_SPEC_MARKDOWN.replace(
      'r11 proposes `WET-2.1`',
      'r11 proposes `WET-2.1` (amended)',
    );
    expect(computeWet2TextHash(amendedSpec)).not.toBe(PINNED_R11_WET2_TEXT_HASH);
    expect(evaluateWet2ContractReceipt(makeSyntheticValidReceipt(), amendedSpec)).toMatchObject({
      ok: false,
      code: 'wet2_hash_mismatch',
    });
    expect(evaluateWet2ContractReceipt(RM0_REPO_BASELINE_RECEIPT, amendedSpec)).toMatchObject({
      ok: false,
      code: 'wet2_hash_mismatch',
    });
  });

  it('refuses obsolete PG9 pages revisions, copied wet2 hashes, and one-byte pages document drift', () => {
    expect(evaluateWet2ContractReceipt(
      makeSyntheticValidReceipt({ pagesSpecRevision: 'r9' }),
      R11_SPEC_MARKDOWN,
    )).toMatchObject({ ok: false, code: 'stale_contract_version' });
    expect(evaluateWet2ContractReceipt(
      makeSyntheticValidReceipt({ pagesSpecRevision: 'revision 9' }),
      R11_SPEC_MARKDOWN,
    )).toMatchObject({ ok: false, code: 'stale_contract_version' });
    expect(evaluateWet2ContractReceipt(
      makeSyntheticValidReceipt({ pagesSpecHash: OBSOLETE_PG9_PAGES_SPEC_HASH }),
      R11_SPEC_MARKDOWN,
    )).toMatchObject({ ok: false, code: 'stale_contract_version' });
    expect(evaluateWet2ContractReceipt(
      makeSyntheticValidReceipt({ pagesSpecHash: PINNED_R11_WET2_TEXT_HASH }),
      R11_SPEC_MARKDOWN,
    )).toMatchObject({ ok: false, code: 'stale_contract_version' });

    const livePagesFixture = '# Pages Plan r10\n\nCites WET-2.1 clauses 18-19 and §6.9.\n';
    const pagesHash = computeNormalizedDocumentHash(livePagesFixture);
    const matchingReceipt = makeSyntheticValidReceipt({ pagesSpecRevision: 'r10', pagesSpecHash: pagesHash });
    expect(evaluateWet2ContractReceipt(matchingReceipt, R11_SPEC_MARKDOWN, livePagesFixture)).toEqual({
      ok: true,
      contractVersion: 'WET-2.1',
      wet2TextHash: PINNED_R11_WET2_TEXT_HASH,
      pagesSpecHash: pagesHash,
    });
    expect(
      evaluateWet2ContractReceipt(matchingReceipt, R11_SPEC_MARKDOWN, livePagesFixture.replaceAll('\n', '\r\n')),
    ).toMatchObject({ ok: true, pagesSpecHash: pagesHash });
    expect(
      evaluateWet2ContractReceipt(matchingReceipt, R11_SPEC_MARKDOWN, `${livePagesFixture} `),
    ).toMatchObject({ ok: false, code: 'pages_hash_mismatch' });
  });

  it('accepts a complete synthetic fixture receipt only when version, hash, clauses, and Track id all match', () => {
    expect(evaluateWet2ContractReceipt(makeSyntheticValidReceipt(), R11_SPEC_MARKDOWN)).toEqual({
      ok: true,
      contractVersion: 'WET-2.1',
      wet2TextHash: PINNED_R11_WET2_TEXT_HASH,
      pagesSpecHash: 'a'.repeat(64),
    });
  });

  it('RM-0 (g) r11 baseline: fails closed with missing_pages_countersignature until pages countersigns WET-2.1', () => {
    const decision = evaluateWet2ContractReceipt(RM0_REPO_BASELINE_RECEIPT, R11_SPEC_MARKDOWN);
    expect(decision).toMatchObject({
      ok: false,
      code: 'missing_pages_countersignature',
      liveWet2TextHash: PINNED_R11_WET2_TEXT_HASH,
    });
  });

  it('RM-0 (g) live spec r16: §6 is WET-2.2, so every WET-2.1 receipt fails closed on the live text', () => {
    const liveSlice = extractWet2Section(LIVE_SPEC_MARKDOWN);
    expect(liveSlice.startsWith('## 6. ')).toBe(true);
    expect(liveSlice).toContain('WET-2.2');
    expect(computeWet2TextHash(LIVE_SPEC_MARKDOWN)).not.toBe(PINNED_R11_WET2_TEXT_HASH);
    expect(evaluateWet2ContractReceipt(makeSyntheticValidReceipt(), LIVE_SPEC_MARKDOWN)).toMatchObject({
      ok: false,
      code: 'wet2_hash_mismatch',
    });
    expect(evaluateWet2ContractReceipt(RM0_REPO_BASELINE_RECEIPT, LIVE_SPEC_MARKDOWN)).toMatchObject({
      ok: false,
      code: 'wet2_hash_mismatch',
    });
  });
});
