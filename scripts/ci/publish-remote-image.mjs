import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { assertConfig } from './publish-image.mjs';
import { publicImage } from './public-image.mjs';

const SHA256 = /^sha256:[a-f0-9]{64}$/;
const MAIN_SHA = /^[a-f0-9]{40}$/;
const LOCAL_REF = 'sentropic-remote:test-ci-remote';
const REMOTE_IMAGE_NAME = 'sentropic-apps-remote';
const CLIENT_LOCK = 'packages/remote/tests/interop-gate/h2a-client/package-lock.json';

function readClientLock() {
  const pkg = JSON.parse(readFileSync(CLIENT_LOCK, 'utf8')).packages?.['node_modules/@sentropic/h2a'];
  if (!pkg?.version || !pkg?.integrity?.startsWith('sha512-')) {
    throw Error('Missing pinned @sentropic/h2a client lock metadata');
  }
  return { version: pkg.version, integrity: pkg.integrity };
}

function docker(...args) {
  return execFileSync('docker', args, { encoding: 'utf8' }).trim();
}

export async function publishRemote(env = process.env, fetchImpl = fetch) {
  if (env.REGISTRY !== 'ghcr.io/rhanka') throw Error('Invalid public GHCR publication');
  if (env.GITHUB_REPOSITORY !== 'rhanka/sentropic') {
    throw Error('Remote image publication is allowed from rhanka/sentropic only');
  }
  if (env.GITHUB_EVENT_NAME !== 'push' || env.GITHUB_REF !== 'refs/heads/main') {
    throw Error('Remote image publication is allowed on push to main only');
  }
  const tag = env.GITHUB_SHA ?? '';
  if (!MAIN_SHA.test(tag)) throw Error('Remote image publication requires a full main commit sha tag');
  const repository = `${env.REGISTRY}/${REMOTE_IMAGE_NAME}`;
  const targetRef = `${repository}:${tag}`;
  const receipt = JSON.parse(readFileSync('remote-image.json', 'utf8'));
  if (receipt.kind !== 'remote' || receipt.ref !== LOCAL_REF || receipt.sourceSha !== tag
    || receipt.runId !== env.GITHUB_RUN_ID || receipt.producer?.job !== 'validate-remote'
    || String(receipt.producer?.attempt) !== env.GITHUB_RUN_ATTEMPT) {
    throw Error('Stale tested remote image receipt');
  }
  for (const field of ['imageId', 'configDigest', 'archiveDigest']) {
    if (!SHA256.test(receipt[field] ?? '')) throw Error(`Missing tested ${field}`);
  }
  if (docker('image', 'inspect', LOCAL_REF, '--format', '{{.Id}}') !== receipt.imageId) {
    throw Error('Loaded remote image differs from tested bytes');
  }
  const remote = spawnSync('docker', ['manifest', 'inspect', targetRef], { encoding: 'utf8' });
  let status = 'published';
  if (remote.status === 0) {
    assertConfig(JSON.parse(remote.stdout), receipt.configDigest, `Immutable tag collision at ${targetRef}`);
    status = 'already-published';
  } else {
    if (!/manifest unknown|no such manifest|manifest not found|NAME_UNKNOWN/i.test(remote.stderr)) {
      throw Error('Cannot establish registry tag identity');
    }
    docker('tag', receipt.imageId, targetRef);
    docker('push', targetRef);
  }
  assertConfig(JSON.parse(docker('manifest', 'inspect', targetRef)), receipt.configDigest);
  const anonymous = await publicImage(targetRef, fetchImpl);
  assertConfig(anonymous.manifest, receipt.configDigest);
  const digest = docker('buildx', 'imagetools', 'inspect', targetRef).match(/^Digest:\s+(sha256:[a-f0-9]{64})$/m)?.[1];
  if (!digest) throw Error('Missing published manifest digest');
  if (anonymous.digest !== digest) throw Error('Anonymous registry digest differs from published manifest');
  const client = readClientLock();
  const image = `${repository}@${digest}`;
  const published = {
    ...receipt,
    source: tag,
    config: receipt.configDigest,
    client,
    status,
    tag,
    digest,
    image,
  };
  writeFileSync('remote-image.published.json', `${JSON.stringify(published, null, 2)}\n`);
  if (env.GITHUB_OUTPUT) {
    appendFileSync(env.GITHUB_OUTPUT, [
      `publication_status=${status}`,
      `publication_image=${image}`,
      `publication_tag=${tag}`,
      `publication_config_digest=${receipt.configDigest}`,
      `publication_archive_digest=${receipt.archiveDigest}`,
      `publication_digest=${digest}`,
    ].join('\n') + '\n');
  }
  if (env.GITHUB_STEP_SUMMARY) {
    appendFileSync(env.GITHUB_STEP_SUMMARY,
      `Remote image (${status}): \`${image}\` (tag \`${tag}\`, config \`${receipt.configDigest}\`, archive \`${receipt.archiveDigest}\`)\n`);
  }
  console.log(`Published tested remote (${status}): ${image} (config ${receipt.configDigest}, archive ${receipt.archiveDigest})`);
  return published;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await publishRemote();
}
