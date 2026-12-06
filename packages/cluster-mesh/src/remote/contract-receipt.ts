import { createHash } from 'node:crypto';

export const WET2_CONTRACT_VERSION = 'WET-2.2' as const;
export const REMOTE_SPEC_REVISION = 'r17' as const;
export const PINNED_R17_WET2_TEXT_HASH =
  '54d975b19305d2837e31d40f783731248e3fd8e4ac397c9b9330815022a28bc3';

/** §6 texts superseded by r17 (§21 to §28 of the spec); a receipt citing one of them is stale. */
export const SUPERSEDED_WET2_TEXT_HASHES: Readonly<Record<string, string>> = Object.freeze({
  'WET-2.1/r11': 'b3c8a8fa7f3eff0c7066d0618c6d4fae1ce7f018e4ce58439e0598f23975035c',
  'r14': '845c45bda909aef5a4eeb604f01b84fd6093317399dc79ca6a28c1d4fcb7b8a8',
  'r15': '35062e208ed694b1e6b532cc58d13ff018eac06e31ab063dada31fdf56e1887a',
  'r16': 'ce2eaa14f27d667fe14ae171f4ab9ca02880addc531237d3d64b1b1f21cde3ba',
  'PG12/pages-pre-r21': '867099aec18faab77f7a65ee8eec19a867f4cbf3aaa545ff34be8001643952ae',
});

export const OBSOLETE_PG9_PAGES_SPEC_HASH =
  'df868b0f801ed11e71de892aa7d8fb1130c085785f3dd8d5305b2465fbf704ee';

/** §6.9 / §10.2 RM-0 (g): the pages conductor must accept clauses 1 to 27, Remote §7.2 and the r17 tenant. */
export const REQUIRED_R17_CLAUSES = Object.freeze([
  'clauses-1-to-27',
  'section-7.2-wire-and-authority-sync',
  'tenant-sentropic-r17',
] as const);

/** §8.4 relaxations whose baseline RM-0 records in Track; a receipt without them is incomplete. */
export const REQUIRED_RX_BASELINE_IDS = Object.freeze([
  'RX-W1', 'RX-W2', 'RX-W3', 'RX-W4', 'RX-W5', 'RX-W6',
  'RX-W7', 'RX-W8', 'RX-W9', 'RX-W10', 'RX-W11',
] as const);

export interface Wet2CountersignatureReceipt {
  readonly contractVersion: string;
  readonly remoteSpecRevision: string;
  readonly wet2TextHash: string;
  readonly pagesSpecRevision: string | null;
  readonly pagesSpecHash: string | null;
  readonly pagesCountersigned: boolean;
  readonly pagesCountersignedBy: string | null;
  readonly acceptedClauses: readonly string[];
  readonly rxBaselineIds: readonly string[];
  readonly trackRecordId: string | null;
}

export type Wet2ReceiptRefusalCode =
  | 'missing_receipt' | 'missing_pages_countersignature' | 'stale_contract_version'
  | 'wet2_hash_mismatch' | 'pages_hash_mismatch' | 'missing_r17_clause_acceptance'
  | 'missing_rx_baseline' | 'missing_track_record';

export type Wet2ReceiptDecision =
  | { readonly ok: true; readonly contractVersion: typeof WET2_CONTRACT_VERSION; readonly wet2TextHash: string; readonly pagesSpecHash: string }
  | { readonly ok: false; readonly code: Wet2ReceiptRefusalCode; readonly reason: string; readonly liveWet2TextHash: string };

const SHA256_HEX = /^[a-f0-9]{64}$/;
const PRE_R21_PAGES_REVISION = /^(?:r|rev(?:ision)?\s*)?(?:[0-9]|1[0-9]|20)$/i;

/** Canonical §6 slice per SPEC_EVOL_REMOTE_FASTLANE.md §10.2: LF-normalized UTF-8 from `## 6.` up to the byte before `## 7.`. */
export function extractWet2Section(markdown: string): string {
  const normalized = markdown.replace(/\r\n?/g, '\n');
  const startMatch = /^## 6\./m.exec(normalized);
  if (!startMatch || startMatch.index === undefined) throw new Error('WET-2 section heading "## 6." not found');
  const rest = normalized.slice(startMatch.index);
  const endMatch = /^## 7\./m.exec(rest);
  if (!endMatch || endMatch.index === undefined) throw new Error('Following section heading "## 7." not found after "## 6."');
  return rest.slice(0, endMatch.index);
}

export function computeNormalizedDocumentHash(markdown: string): string {
  return createHash('sha256').update(Buffer.from(markdown.replace(/\r\n?/g, '\n'), 'utf8')).digest('hex');
}

export function computeWet2TextHash(markdown: string): string {
  return createHash('sha256').update(Buffer.from(extractWet2Section(markdown), 'utf8')).digest('hex');
}

export function evaluateWet2ContractReceipt(
  receipt: Wet2CountersignatureReceipt | null,
  liveSpecMarkdown: string,
  livePagesMarkdown?: string,
): Wet2ReceiptDecision {
  const liveWet2TextHash = computeWet2TextHash(liveSpecMarkdown);
  if (!receipt) {
    return { ok: false, code: 'missing_receipt', reason: 'No WET-2.2 countersignature receipt is recorded', liveWet2TextHash };
  }
  if (receipt.contractVersion !== WET2_CONTRACT_VERSION || receipt.remoteSpecRevision !== REMOTE_SPEC_REVISION) {
    return {
      ok: false,
      code: 'stale_contract_version',
      reason: `Receipt targets ${receipt.contractVersion}/${receipt.remoteSpecRevision}; expected ${WET2_CONTRACT_VERSION}/${REMOTE_SPEC_REVISION}`,
      liveWet2TextHash,
    };
  }
  if (receipt.wet2TextHash !== liveWet2TextHash) {
    return {
      ok: false,
      code: 'wet2_hash_mismatch',
      reason: `Receipt wet2TextHash ${receipt.wet2TextHash} does not match live §6 hash ${liveWet2TextHash}`,
      liveWet2TextHash,
    };
  }
  if (
    !receipt.pagesCountersigned || !receipt.pagesCountersignedBy?.trim()
    || !receipt.pagesSpecRevision?.trim() || !receipt.pagesSpecHash || !SHA256_HEX.test(receipt.pagesSpecHash)
  ) {
    return {
      ok: false,
      code: 'missing_pages_countersignature',
      reason: 'Pages conductor has not countersigned WET-2.2 with a citing pages revision hash',
      liveWet2TextHash,
    };
  }
  if (
    PRE_R21_PAGES_REVISION.test(receipt.pagesSpecRevision.trim())
    || receipt.pagesSpecHash === OBSOLETE_PG9_PAGES_SPEC_HASH
    || Object.values(SUPERSEDED_WET2_TEXT_HASHES).includes(receipt.pagesSpecHash)
    || receipt.pagesSpecHash === liveWet2TextHash
  ) {
    return {
      ok: false,
      code: 'stale_contract_version',
      reason: `Pages revision ${receipt.pagesSpecRevision} (${receipt.pagesSpecHash}) cannot countersign ${WET2_CONTRACT_VERSION}`,
      liveWet2TextHash,
    };
  }
  if (livePagesMarkdown !== undefined) {
    const livePagesHash = computeNormalizedDocumentHash(livePagesMarkdown);
    if (receipt.pagesSpecHash !== livePagesHash) {
      return {
        ok: false,
        code: 'pages_hash_mismatch',
        reason: `Receipt pagesSpecHash ${receipt.pagesSpecHash} does not match live pages document hash ${livePagesHash}`,
        liveWet2TextHash,
      };
    }
  }
  const missingClauses = REQUIRED_R17_CLAUSES.filter((c) => !receipt.acceptedClauses.includes(c));
  if (missingClauses.length > 0) {
    return {
      ok: false,
      code: 'missing_r17_clause_acceptance',
      reason: `Missing WET-2.2 r17 countersigned clause acceptance: ${missingClauses.join(', ')}`,
      liveWet2TextHash,
    };
  }
  const missingRx = REQUIRED_RX_BASELINE_IDS.filter((id) => !receipt.rxBaselineIds.includes(id));
  if (missingRx.length > 0) {
    return {
      ok: false,
      code: 'missing_rx_baseline',
      reason: `Missing §8.4 RX baseline recording: ${missingRx.join(', ')}`,
      liveWet2TextHash,
    };
  }
  if (!receipt.trackRecordId?.trim()) {
    return { ok: false, code: 'missing_track_record', reason: 'Countersignature receipt is missing its Track record identifier', liveWet2TextHash };
  }
  return { ok: true, contractVersion: WET2_CONTRACT_VERSION, wet2TextHash: liveWet2TextHash, pagesSpecHash: receipt.pagesSpecHash };
}

/** Live repository baseline: r17 §6 merged, pages r21 / PS-K8 countersignature pending (never fake). */
export const RM0_REPO_BASELINE_RECEIPT: Wet2CountersignatureReceipt = Object.freeze({
  contractVersion: WET2_CONTRACT_VERSION,
  remoteSpecRevision: REMOTE_SPEC_REVISION,
  wet2TextHash: PINNED_R17_WET2_TEXT_HASH,
  pagesSpecRevision: null,
  pagesSpecHash: null,
  pagesCountersigned: false,
  pagesCountersignedBy: null,
  acceptedClauses: Object.freeze([]),
  rxBaselineIds: Object.freeze([...REQUIRED_RX_BASELINE_IDS]),
  trackRecordId: null,
});
