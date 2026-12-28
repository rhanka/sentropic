// Q5 release-receipt OCI tag (stp-apps contract, owner decision « Les deux »):
// receipt shape — build and validate the release-receipt.json carried by the
// immutable GHCR tag release-receipt-<main sha>. Per image: configDigest,
// archiveDigest, pushed manifest digest; plus the tested_tree qualification,
// the api-tool image digest, and the published library digests. The images
// array also accepts kinds recorded in earlier releases.
import { createHash } from 'node:crypto';

export const RECEIPT_FILE = 'release-receipt.json';
// Recorded as an image config LABEL by the Dockerfile (docker build stores
// LABEL in .Config.Labels — NOT in manifest layer annotations).
export const RECEIPT_FILE_DIGEST_LABEL = 'org.sentropic.release-receipt.sha256';
const DIGEST = /^sha256:[a-f0-9]{64}$/;
const SHA = /^[a-f0-9]{40}$/;
const TREE = /^[a-f0-9]{40}$/;
const POSITIVE_INTEGER = /^[1-9][0-9]*$/;
export const receiptTag = (sha) => {
  if (!SHA.test(sha ?? '')) throw Error(`Invalid main SHA for the release-receipt tag: ${sha}`);
  return `release-receipt-${sha}`;
};

export const sha256Of = (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

// One published image entry: the identity fields produced by
// scripts/ci/publish-image.mjs
// (`*-image.published.json`). Missing or invalid fields fail closed.
export function imageEntry(kind, published, sourceSha) {
  if (!published || typeof published !== 'object') throw Error(`Missing publication receipt for ${kind}`);
  for (const field of ['configDigest', 'archiveDigest', 'digest']) {
    if (!DIGEST.test(published[field] ?? '')) throw Error(`Invalid ${field} for ${kind}: ${published[field]}`);
  }
  if (published.kind !== kind) throw Error(`Publication receipt kind mismatch for ${kind}: ${published.kind}`);
  if (published.sourceSha !== sourceSha) throw Error(`Publication receipt source mismatch for ${kind}: ${published.sourceSha} (expected ${sourceSha})`);
  if (typeof published.image !== 'string' || !published.image.endsWith(`@${published.digest}`)) {
    throw Error(`Publication receipt image does not pin its digest for ${kind}: ${published.image}`);
  }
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

// One published library entry, from the release-receipts assess-chain verdict
// evidence (verdict.evidence.publications, kind === 'package'): the npm
// version and the qualified sha256 digest recorded by the publisher.
export function libraryEntry(publication) {
  if (!publication || publication.kind !== 'package') throw Error('Missing library publication evidence');
  if (typeof publication.name !== 'string' || publication.name.length === 0) throw Error('Invalid library publication name');
  if (typeof publication.ref !== 'string' || publication.ref.length === 0) throw Error(`Invalid library version for ${publication.name}`);
  if (!DIGEST.test(publication.digest ?? '')) throw Error(`Invalid library digest for ${publication.name}: ${publication.digest}`);
  return { name: publication.name, version: publication.ref, digest: publication.digest };
}

// The Q5 receipt shape consumed by the sentropic-apps qualification workflow.
// `verdict` is the release-receipts assess-chain output (release-receipt.json
// artifact of the release-receipts job); `publications` maps kind -> parsed
// *-image.published.json; `apiTool` carries the api-tool registry image digest.
export function buildReceipt({ sha, runId, attempt, tree, verdict, qualifications = {}, publications = {}, apiTool }) {
  if (!SHA.test(sha ?? '')) throw Error(`Invalid source SHA: ${sha}`);
  if (!verdict || verdict.ok !== true) throw Error('Refusing to tag a release receipt whose verdict is not PASS');
  if (verdict.evidence?.source?.sha !== sha) throw Error(`Verdict source mismatch: ${verdict.evidence?.source?.sha} (expected ${sha})`);
  if (!DIGEST.test(apiTool?.digest ?? '')) throw Error(`Invalid api-tool image digest: ${apiTool?.digest}`);
  if (typeof apiTool.image !== 'string' || !apiTool.image.startsWith('ghcr.io/')) throw Error(`Invalid api-tool image ref: ${apiTool?.image}`);
  const images = [];
  for (const kind of Object.keys(publications)) {
    images.push(imageEntry(kind, publications[kind], sha));
  }
  if (images.length === 0) throw Error('No published image receipt supplied');
  const libraries = (verdict.evidence?.publications ?? [])
    .filter((publication) => publication?.kind === 'package' && publication.status === 'published')
    .map(libraryEntry);
  const sourceTree = tree ?? verdict.evidence?.source?.tree;
  // The workflow always passes --source-tree "$(git rev-parse 'HEAD^{tree}')"
  // and the release-receipts verdict carries the same tree: a missing tree
  // fails closed instead of tagging a receipt without its tested tree.
  if (!TREE.test(sourceTree ?? '')) throw Error(`Invalid source tree: ${sourceTree}`);
  return {
    schema: 1,
    kind: 'release-receipt',
    sourceSha: sha,
    tree: sourceTree,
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
    libraries,
    apiTool: { image: apiTool.image, digest: apiTool.digest },
  };
}

export function validateReceipt(receipt) {
  if (receipt?.kind !== 'release-receipt' || receipt.schema !== 1) throw Error('Invalid release-receipt schema');
  if (!SHA.test(receipt.sourceSha ?? '')) throw Error('Invalid release-receipt sourceSha');
  if (!TREE.test(receipt.tree ?? '')) throw Error('Invalid release-receipt tree');
  if (typeof receipt.runId !== 'string' || !POSITIVE_INTEGER.test(receipt.runId)) throw Error('Invalid release-receipt runId');
  if (typeof receipt.attempt !== 'string' || !POSITIVE_INTEGER.test(receipt.attempt)) throw Error('Invalid release-receipt attempt');
  if (!DIGEST.test(receipt.apiTool?.digest ?? '')) throw Error('Invalid release-receipt apiTool digest');
  if (typeof receipt.apiTool?.image !== 'string' || !receipt.apiTool.image.startsWith('ghcr.io/')) throw Error('Invalid release-receipt apiTool image');
  if (!Array.isArray(receipt.images) || receipt.images.length === 0) throw Error('Release receipt carries no image');
  for (const entry of receipt.images) {
    for (const field of ['configDigest', 'archiveDigest', 'manifestDigest']) {
      if (!DIGEST.test(entry?.[field] ?? '')) throw Error(`Invalid ${field} for ${entry?.kind ?? '?'}`);
    }
    if (entry.sourceSha !== receipt.sourceSha) throw Error(`Image ${entry?.kind ?? '?'} sourceSha differs from the receipt sourceSha`);
  }
  if (!Array.isArray(receipt.libraries)) throw Error('Release receipt carries no libraries array');
  for (const library of receipt.libraries) {
    if (typeof library?.name !== 'string' || typeof library?.version !== 'string' || !DIGEST.test(library?.digest ?? '')) {
      throw Error('Invalid release-receipt library entry');
    }
  }
  return receipt;
}
