// Q5 release-receipt OCI tag: registry side — anonymous GHCR token reads
// (same flow as scripts/ci/public-image.mjs), the immutability guard, and the
// OCI artifact push via the runner's `docker` (scratch image carrying the
// receipt file, same mechanism as scripts/ci/api-tool-registry.mjs; `oras` is
// NOT installed on GitHub runners and NOT used). Zero Python.
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { RECEIPT_FILE, RECEIPT_FILE_DIGEST_ANNOTATION, sha256Of } from './release-receipt-oci-shape.mjs';

export const RECEIPT_REPOSITORY = 'rhanka/sentropic-release-receipts';

async function ghcrToken(repository, fetchImpl) {
  const response = await fetchImpl(`https://ghcr.io/token?service=ghcr.io&scope=repository:${repository}:pull`);
  if (!response.ok) throw Error(`Anonymous GHCR token refused for ${repository}`);
  return (await response.json()).token;
}

// Read the manifest currently held by `repo:tag`. Returns null when the tag is
// absent; throws on any other registry failure (fail closed, never push blind).
export async function readRemoteManifest(repo, tag, fetchImpl = fetch) {
  const token = await ghcrToken(repo, fetchImpl);
  const response = await fetchImpl(`https://ghcr.io/v2/${repo}/manifests/${tag}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json' },
  });
  if (response.status === 404) return null;
  if (!response.ok) throw Error(`Cannot read ${repo}:${tag} from GHCR (HTTP ${response.status})`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const digest = sha256Of(bytes);
  if (digest !== response.headers.get('docker-content-digest')) throw Error(`GHCR manifest digest mismatch for ${repo}:${tag}`);
  return { digest, manifest: JSON.parse(bytes.toString('utf8')) };
}

// The immutability guard: an existing tag is never overwritten. The guard
// compares the receipt file digest recorded in the layer annotation of the
// existing manifest with the digest of the bytes about to be pushed.
// Returns null when the push may proceed (tag absent), 'identical' when the tag
// already holds exactly these bytes (idempotent no-op), or a problem string.
export function immutabilityGuard(existing, receiptBytes) {
  if (existing === null) return null;
  const layers = existing.manifest?.layers ?? [];
  if (layers.length !== 1) return `tag already holds an unexpected manifest (${layers.length} layers)`;
  const recorded = layers[0].annotations?.[RECEIPT_FILE_DIGEST_ANNOTATION];
  const actual = sha256Of(receiptBytes);
  if (recorded !== actual) return `immutable tag already exists with different receipt bytes (recorded ${recorded ?? 'none'}, actual ${actual})`;
  return 'identical';
}

const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();

// Push the receipt as a scratch OCI image whose single layer carries exactly the
// receipt file (same push mechanism as scripts/ci/api-tool-registry.mjs). The
// layer digest annotation recorded on the pushed manifest is the receipt file
// digest, which is what the immutability guard compares on a re-run.
// `buildAndPush` is injectable for tests; the real path shells out to docker.
export function pushReceiptArtifact({ repo, tag, workDir, receiptFile, buildAndPush }) {
  const ref = `${repo}:${tag}`;
  const push = buildAndPush ?? ((imageRef, dir, file) => {
    const dockerfile = ['FROM scratch', `COPY ${file} /${RECEIPT_FILE}`,
      `LABEL ${RECEIPT_FILE_DIGEST_ANNOTATION}="${sha256Of(readFileSync(`${dir}/${file}`))}"`,
      `LABEL org.opencontainers.image.title="${RECEIPT_FILE}"`].join('\n');
    const build = spawnSync('docker', ['build', '-t', imageRef, '-f', '-', dir], { input: `${dockerfile}\n`, encoding: 'utf8' });
    if (build.status !== 0) throw Error(`docker build of the receipt artifact failed: ${build.stderr}`);
    const pushed = spawnSync('docker', ['push', imageRef], { encoding: 'utf8' });
    if (pushed.status !== 0) throw Error(`docker push of ${imageRef} failed: ${pushed.stderr}`);
  });
  push(ref, workDir, receiptFile);
  // The pushed manifest digest, read back from the registry through dockerd.
  const digest = docker('buildx', 'imagetools', 'inspect', ref).match(/^Digest:\s+(sha256:[a-f0-9]{64})$/m)?.[1];
  if (!digest) throw Error(`Missing pushed manifest digest for ${ref}`);
  return { ref, manifestDigest: digest };
}
