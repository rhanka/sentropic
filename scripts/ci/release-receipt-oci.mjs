#!/usr/bin/env node
// Q5 release-receipt OCI tag (stp-apps contract): CLI entry point.
//   build — assemble release-receipt.json from the assess-chain verdict, the
//           downloaded *-image.published.json receipts and the api-tool digest.
//   push  — immutability guard via registry tag read, then OCI push via docker.
// Shape logic: release-receipt-oci-shape.mjs. Registry/push: release-receipt-oci-registry.mjs.
// The push mode reads GHCR with the workflow token (GHCR_TOKEN=user:password,
// provisioned by the publisher job like scripts/ci/publish-image.mjs:23 does
// through docker login) so pre/post-push reads work on a private package.
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { RECEIPT_FILE, buildReceipt, receiptTag, validateReceipt } from './release-receipt-oci-shape.mjs';
import { RECEIPT_REPOSITORY, pushReceiptArtifact, readRecordedReceipt, readRemoteManifest } from './release-receipt-oci-registry.mjs';

export async function main(argv, env = process.env, fetchImpl = fetch, pushArtifact = pushReceiptArtifact) {
  const [mode, ...rest] = argv;
  const argValue = (flag) => { const i = rest.indexOf(flag); return i >= 0 ? rest[i + 1] : undefined; };
  if (mode === 'build') {
    const out = argValue('--out') ?? RECEIPT_FILE;
    const receipt = buildReceipt({
      sha: argValue('--sha'), runId: argValue('--run-id'), attempt: argValue('--attempt'),
      tree: argValue('--source-tree') || undefined,
      verdict: JSON.parse(readFileSync(argValue('--verdict'), 'utf8')),
      qualifications: {
        mode: argValue('--qualification-mode'),
        testedTree: argValue('--tested-tree'),
        run: argValue('--qualification-run') || null,
        attempt: argValue('--qualification-attempt') || null,
        headSha: argValue('--qualification-head-sha') || null,
        tree: argValue('--qualification-tree') || null,
      },
      publications: Object.fromEntries(['api', 'ui', 'e2e'].flatMap((kind) => {
        const file = argValue(`--${kind}-published`);
        return file ? [[kind, JSON.parse(readFileSync(file, 'utf8'))]] : [];
      })),
      apiTool: { image: argValue('--api-tool-image'), digest: argValue('--api-tool-digest') },
    });
    validateReceipt(receipt);
    writeFileSync(out, `${JSON.stringify(receipt, null, 2)}\n`);
    console.log(`release-receipt: wrote ${out} for ${receipt.sourceSha} (images: ${receipt.images.map((e) => e.kind).join(', ')}; libraries: ${receipt.libraries.map((l) => l.name).join(', ') || 'none'})`);
    return receipt;
  }
  if (mode === 'push') {
    const repo = argValue('--repo') ?? RECEIPT_REPOSITORY;
    const sha = argValue('--sha');
    const tag = receiptTag(sha);
    const file = argValue('--file') ?? RECEIPT_FILE;
    const workDir = argValue('--workdir') ?? process.cwd();
    const receiptPath = `${workDir}/${file}`;
    const receiptBytes = readFileSync(receiptPath);
    const receipt = validateReceipt(JSON.parse(receiptBytes.toString('utf8')));
    // The tag name and the receipt content must name the same main SHA.
    if (receipt.sourceSha !== sha) throw Error(`Receipt sourceSha ${receipt.sourceSha} does not match the tag SHA ${sha}`);
    const auth = env.GHCR_TOKEN || undefined;
    const existing = await readRemoteManifest(repo, tag, fetchImpl, auth);
    if (existing !== null) {
      const recordedBytes = await readRecordedReceipt(existing);
      if (recordedBytes.equals(receiptBytes)) {
        console.log(`release-receipt-tag: ${repo}:${tag} already holds the identical receipt (${existing.digest}); nothing to push`);
        return { status: 'identical', digest: existing.digest };
      }
      const { attempt: recordedAttempt, ...recorded } = validateReceipt(JSON.parse(recordedBytes.toString('utf8')));
      const { attempt, ...current } = receipt;
      // Only the current workflow's attempt may advance. Qualification attempt
      // identifies the tested PR run and remains part of the comparison.
      if (BigInt(attempt) <= BigInt(recordedAttempt) || !isDeepStrictEqual(current, recorded)) {
        throw Error(`${repo}:${tag} immutable tag already exists with different receipt bytes`);
      }
      // The workflow uploads this same file as the tagged receipt artifact.
      writeFileSync(receiptPath, recordedBytes);
      console.log(`release-receipt-tag: reused ${repo}:${tag} (${existing.digest}) from attempt ${recordedAttempt}`);
      return { status: 'reused', digest: existing.digest };
    }
    const pushed = pushArtifact({ repo, tag, workDir, receiptFile: file });
    const remote = await readRemoteManifest(repo, tag, fetchImpl, auth);
    if (remote === null || remote.digest !== pushed.manifestDigest) throw Error(`Post-push verification failed for ${repo}:${tag}`);
    console.log(`release-receipt-tag: published ${pushed.ref} (manifest ${pushed.manifestDigest})`);
    return { status: 'published', ref: pushed.ref, digest: pushed.manifestDigest };
  }
  throw Error('Usage: release-receipt-oci.mjs build --sha <sha> --run-id <id> --attempt <n> --verdict <file> [--api-published F] [--ui-published F] [--e2e-published F] --api-tool-image REF --api-tool-digest D [--out F]\n       release-receipt-oci.mjs push --sha <sha> [--repo rhanka/sentropic-release-receipts] [--file release-receipt.json] [--workdir DIR]');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(process.argv.slice(2));
}
