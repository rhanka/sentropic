// Q5 release-receipt OCI tag (stp-apps contract, owner decision « Les deux »):
// receipt shape — build and validate the release-receipt.json carried by the
// immutable GHCR tag release-receipt-<main sha>. Per image: configDigest,
// archiveDigest, pushed manifest digest; plus the tested_tree qualification
// and the api-tool image digest. `images` is an ARRAY (not a kind-keyed map)
// so another lane (ci/publish-remote-image, Helium) can append a `remote`
// image entry without changing the schema — same array-of-publications
// pattern as scripts/ci/release-receipt.mjs.
import { createHash } from 'node:crypto';

export const RECEIPT_FILE = 'release-receipt.json';
export const RECEIPT_FILE_DIGEST_ANNOTATION = 'org.sentropic.release-receipt.sha256';
const DIGEST = /^sha256:[a-f0-9]{64}$/;
const SHA = /^[a-f0-9]{40}$/;

export const receiptTag = (sha) => {
  if (!SHA.test(sha ?? '')) throw Error(`Invalid main SHA for the release-receipt tag: ${sha}`);
  return `release-receipt-${sha}`;
};

export const sha256Of = (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

// One published image entry: the identity fields produced by
// scripts/ci/publish-image.mjs (`*-image.published.json`). Missing or invalid
// fields fail closed.
export function imageEntry(kind, published) {
  if (!published || typeof published !== 'object') throw Error(`Missing publication receipt for ${kind}`);
  for (const field of ['configDigest', 'archiveDigest', 'digest']) {
    if (!DIGEST.test(published[field] ?? '')) throw Error(`Invalid ${field} for ${kind}: ${published[field]}`);
  }
  if (published.kind !== kind) throw Error(`Publication receipt kind mismatch for ${kind}: ${published.kind}`);
  return {
    kind,
    ref: published.ref,
    image: published.image,
    configDigest: published.configDigest,
    archiveDigest: published.archiveDigest,
    manifestDigest: published.digest,
    sourceSha: published.sourceSha,
    runId: String(published.runId),
  };
}

// The Q5 receipt shape consumed by the sentropic-apps qualification workflow.
// `verdict` is the release-receipts assess-chain output (release-receipt.json
// artifact of the release-receipts job); `publications` maps kind -> parsed
// *-image.published.json; `apiTool` carries the api-tool registry image digest.
export function buildReceipt({ sha, runId, attempt, tree, verdict, qualifications = {}, publications = {}, apiTool }) {
  if (!SHA.test(sha ?? '')) throw Error(`Invalid source SHA: ${sha}`);
  if (!verdict || verdict.ok !== true) throw Error('Refusing to tag a release receipt whose verdict is not PASS');
  if (!DIGEST.test(apiTool?.digest ?? '')) throw Error(`Invalid api-tool image digest: ${apiTool?.digest}`);
  const images = [];
  for (const kind of Object.keys(publications)) {
    images.push(imageEntry(kind, publications[kind]));
  }
  if (images.length === 0) throw Error('No published image receipt supplied');
  return {
    schema: 1,
    kind: 'release-receipt',
    sourceSha: sha,
    tree: tree ?? verdict.evidence?.source?.tree ?? null,
    runId: String(runId),
    attempt: String(attempt),
    qualification: {
      mode: qualifications.mode ?? verdict.evidence?.qualification?.mode ?? 'in-run',
      testedTree: qualifications.testedTree === true || qualifications.testedTree === 'true',
      run: qualifications.run ?? null,
      attempt: qualifications.attempt ?? null,
      headSha: qualifications.headSha ?? null,
      tree: qualifications.tree ?? null,
    },
    verdict: verdict.summary,
    images,
    apiTool: { image: apiTool.image, digest: apiTool.digest },
  };
}

export function validateReceipt(receipt) {
  if (receipt?.kind !== 'release-receipt' || receipt.schema !== 1) throw Error('Invalid release-receipt schema');
  if (!SHA.test(receipt.sourceSha ?? '')) throw Error('Invalid release-receipt sourceSha');
  if (!DIGEST.test(receipt.apiTool?.digest ?? '')) throw Error('Invalid release-receipt apiTool digest');
  if (!Array.isArray(receipt.images) || receipt.images.length === 0) throw Error('Release receipt carries no image');
  for (const entry of receipt.images) {
    for (const field of ['configDigest', 'archiveDigest', 'manifestDigest']) {
      if (!DIGEST.test(entry?.[field] ?? '')) throw Error(`Invalid ${field} for ${entry?.kind ?? '?'}`);
    }
  }
  return receipt;
}
