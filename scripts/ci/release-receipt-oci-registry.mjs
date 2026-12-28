// Q5 release-receipt OCI tag: registry side — authenticated GHCR reads (the
// workflow token provisions a pull token exactly like `docker login` does for
// scripts/ci/publish-image.mjs:23), the immutability guard over the image
// config labels (where `docker build` LABEL actually writes them, same read as
// scripts/ci/api-tool-registry.mjs:57), and the OCI artifact push via the
// runner's `docker` (scratch image carrying the receipt file, same mechanism
// as scripts/ci/api-tool-registry.mjs; `oras` is NOT installed on GitHub
// runners and NOT used). Zero Python.
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { RECEIPT_FILE, RECEIPT_FILE_DIGEST_LABEL, sha256Of } from './release-receipt-oci-shape.mjs';

// Bare GHCR repository path (HTTP API URLs only). Every docker reference is
// built through dockerRef() below, which qualifies it with the registry host —
// a bare `rhanka/...` reference would resolve to Docker Hub, not GHCR.
export const RECEIPT_REPOSITORY = 'rhanka/sentropic-release-receipts';
export const GHCR_HOST = 'ghcr.io';

export function dockerRef(repo, tag) {
  if (!/^[a-z0-9]+(?:[._-][a-z0-9]+)*\/[a-z0-9]+(?:[._-][a-z0-9]+)*$/.test(repo ?? '')) {
    throw Error(`Invalid GHCR repository path: ${repo}`);
  }
  return `${GHCR_HOST}/${repo}:${tag}`;
}

// Pull-scoped GHCR token. With GHCR_TOKEN (the workflow token, passed by the
// publisher job) the token request is authenticated with HTTP Basic, exactly
// like the runner's `docker login` credentials; without it the request is
// anonymous (public packages only). The publisher job always passes the token
// so pre-push and post-push reads work while the package is still private.
async function ghcrToken(repository, fetchImpl, auth) {
  const headers = auth ? { Authorization: `Basic ${Buffer.from(auth).toString('base64')}` } : {};
  const response = await fetchImpl(`https://ghcr.io/token?service=ghcr.io&scope=repository:${repository}:pull`, { headers });
  if (!response.ok) throw Error(`GHCR token refused for ${repository} (HTTP ${response.status})`);
  return (await response.json()).token;
}

// Read the manifest and image config currently held by `repo:tag`. Returns
// null when the tag is absent; throws on any other registry failure (fail
// closed, never push blind). `auth` is "user:password" for the workflow-token
// read; omit it only for an anonymous read of a public package.
export async function readRemoteManifest(repo, tag, fetchImpl = fetch, auth) {
  const token = await ghcrToken(repo, fetchImpl, auth);
  const fetchBlob = (digest) => fetchImpl(`https://ghcr.io/v2/${repo}/blobs/${digest}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const accept = 'application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json';
  const response = await fetchImpl(`https://ghcr.io/v2/${repo}/manifests/${tag}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: accept },
  });
  if (response.status === 404) return null;
  if (!response.ok) throw Error(`Cannot read ${repo}:${tag} from GHCR (HTTP ${response.status})`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const digest = sha256Of(bytes);
  if (digest !== response.headers.get('docker-content-digest')) throw Error(`GHCR manifest digest mismatch for ${repo}:${tag}`);
  const manifest = JSON.parse(bytes.toString('utf8'));
  // The receipt digest is recorded in the image config labels (Dockerfile
  // LABEL), not in layer annotations: fetch the config blob to read it back,
  // verifying its bytes against the digest the manifest pins (fail closed on
  // a tampered or misaddressed blob).
  let labels = {};
  const configDigest = manifest.config?.digest;
  if (configDigest) {
    const configResponse = await fetchBlob(configDigest);
    if (!configResponse.ok) throw Error(`Cannot read the image config of ${repo}:${tag} (HTTP ${configResponse.status})`);
    const configBytes = Buffer.from(await configResponse.arrayBuffer());
    if (sha256Of(configBytes) !== configDigest) throw Error(`GHCR config digest mismatch for ${repo}:${tag}`);
    labels = JSON.parse(configBytes.toString('utf8')).config?.Labels ?? {};
  }
  return { digest, manifest, labels, fetchBlob };
}

// The scratch image has one compressed tar layer with the receipt at its root.
// Read it from the verified manifest's layer and extract only to stdout.
export async function readRecordedReceipt({ manifest, labels, fetchBlob }) {
  const layers = manifest.layers;
  if (!Array.isArray(layers) || layers.length !== 1) throw Error('Release receipt tag has an unexpected manifest layer count');
  const layerDigest = layers[0]?.digest;
  if (!/^sha256:[a-f0-9]{64}$/.test(layerDigest ?? '')) throw Error('Invalid release receipt layer digest');
  const recordedDigest = labels[RECEIPT_FILE_DIGEST_LABEL];
  if (!/^sha256:[a-f0-9]{64}$/.test(recordedDigest ?? '')) throw Error('Missing or invalid release receipt digest label');
  const response = await fetchBlob(layerDigest);
  if (!response.ok) throw Error(`Cannot read the release receipt layer (HTTP ${response.status})`);
  const layer = Buffer.from(await response.arrayBuffer());
  if (sha256Of(layer) !== layerDigest) throw Error('Release receipt layer digest mismatch');
  let bytes;
  try {
    bytes = execFileSync('tar', ['-xzOf', '-', RECEIPT_FILE], { input: layer, stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (cause) {
    throw Error('Cannot extract the recorded release receipt', { cause });
  }
  if (sha256Of(bytes) !== recordedDigest) throw Error('Recorded release receipt digest mismatch');
  return bytes;
}

const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();

// Push the receipt as a scratch OCI image whose single layer carries exactly the
// receipt file (same push mechanism as scripts/ci/api-tool-registry.mjs). The
// receipt file digest is recorded as an image config LABEL for verifying the
// extracted receipt on a re-run; --provenance=false keeps the push a
// single manifest (no attestation index). `buildAndPush` is injectable for
// tests; the real path shells out to docker.
export function pushReceiptArtifact({ repo, tag, workDir, receiptFile, buildAndPush, dockerCli }) {
  const ref = dockerRef(repo, tag);
  const push = buildAndPush ?? ((imageRef, dir, file) => {
    const dockerfile = ['FROM scratch', `COPY ${file} /${RECEIPT_FILE}`,
      `LABEL ${RECEIPT_FILE_DIGEST_LABEL}="${sha256Of(readFileSync(`${dir}/${file}`))}"`,
      `LABEL org.opencontainers.image.title="${RECEIPT_FILE}"`].join('\n');
    const build = spawnSync('docker', ['build', '--provenance=false', '-t', imageRef, '-f', '-', dir], { input: `${dockerfile}\n`, encoding: 'utf8' });
    if (build.status !== 0) throw Error(`docker build of the receipt artifact failed: ${build.stderr}`);
    const pushed = spawnSync('docker', ['push', imageRef], { encoding: 'utf8' });
    if (pushed.status !== 0) throw Error(`docker push of ${imageRef} failed: ${pushed.stderr}`);
  });
  push(ref, workDir, receiptFile);
  // The pushed manifest digest, read back from the registry through dockerd.
  const inspect = dockerCli ?? docker;
  const digest = inspect('buildx', 'imagetools', 'inspect', ref).match(/^Digest:\s+(sha256:[a-f0-9]{64})$/m)?.[1];
  if (!digest) throw Error(`Missing pushed manifest digest for ${ref}`);
  return { ref, manifestDigest: digest };
}
