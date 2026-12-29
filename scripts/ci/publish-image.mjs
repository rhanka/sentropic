import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { publicImage } from './public-image.mjs';

export function assertConfig(manifest, testedId, context = 'Published image') {
  if (!/^sha256:[a-f0-9]{64}$/.test(testedId) || manifest.config?.digest !== testedId) {
    throw Error(`Registry config digest differs from the tested image: ${context}; expected ${testedId}, received ${manifest.config?.digest ?? 'missing config'}`);
  }
}

function docker(...args) { return execFileSync('docker', args, { encoding: 'utf8' }).trim(); }

export async function publish(kind, env = process.env, fetchImpl = fetch) {
  if (!['api', 'ui', 'e2e'].includes(kind) || env.REGISTRY !== 'ghcr.io/rhanka') throw Error('Invalid public GHCR publication');
  const tag = env[`${kind.toUpperCase()}_VERSION`];
  if (!/^[a-f0-9]{6}$/.test(tag)) throw Error('Publication requires an immutable content tag');
  const ref = `${env.REGISTRY}/sentropic-${kind}:${tag}`;
  const receipt = JSON.parse(readFileSync(`${kind}-image.json`, 'utf8'));
  // Rerunning only the failed jobs keeps the image that an earlier attempt of this run built and tested.
  const attempt = String(receipt.producer.attempt);
  if (receipt.ref !== ref || receipt.sourceSha !== env.GITHUB_SHA || receipt.runId !== env.GITHUB_RUN_ID || receipt.kind !== kind
    || !/^[1-9][0-9]*$/.test(attempt) || !(Number(attempt) <= Number(env.GITHUB_RUN_ATTEMPT))) throw Error('Stale tested image receipt');
  if (!/^sha256:[a-f0-9]{64}$/.test(receipt.configDigest ?? '')) throw Error('Missing tested config digest');
  if (docker('image', 'inspect', ref, '--format', '{{.Id}}') !== receipt.imageId) throw Error('Loaded image differs from tested bytes');
  const remote = spawnSync('docker', ['manifest', 'inspect', ref], { encoding: 'utf8' });
  if (remote.status === 0) assertConfig(JSON.parse(remote.stdout), receipt.configDigest, `Immutable tag collision at ${ref}`);
  else {
    if (!/manifest unknown|no such manifest|manifest not found|NAME_UNKNOWN/i.test(remote.stderr)) throw Error('Cannot establish registry tag identity');
    docker('push', ref);
  }
  assertConfig(JSON.parse(docker('manifest', 'inspect', ref)), receipt.configDigest);
  const anonymous = await publicImage(ref, fetchImpl);
  assertConfig(anonymous.manifest, receipt.configDigest);
  const digest = docker('buildx', 'imagetools', 'inspect', ref).match(/^Digest:\s+(sha256:[a-f0-9]{64})$/m)?.[1];
  if (!digest) throw Error('Missing published manifest digest');
  if (anonymous.digest !== digest) throw Error('Anonymous registry digest differs from published manifest');
  // Deployments resolve the server by the main commit whose checks qualified it.
  if (kind === 'api') {
    const commit = `${env.REGISTRY}/sentropic-api:commit-${receipt.sourceSha}`;
    docker('tag', receipt.imageId, commit);
    docker('push', commit);
    if ((await publicImage(commit, fetchImpl)).digest !== digest) throw Error('Commit alias differs from the tested publication digest');
  }
  // Promote the very same local/tested artifact; never pull a mutable tag.
  docker('tag', receipt.imageId, `${env.REGISTRY}/sentropic-${kind}:main`);
  docker('push', `${env.REGISTRY}/sentropic-${kind}:main`);
  assertConfig(JSON.parse(docker('manifest', 'inspect', `${env.REGISTRY}/sentropic-${kind}:main`)), receipt.configDigest);
  if ((await publicImage(`${env.REGISTRY}/sentropic-${kind}:main`, fetchImpl)).digest !== digest) throw Error('Main alias differs from the tested publication digest');
  const published = { ...receipt, digest, image: `${env.REGISTRY}/sentropic-${kind}@${digest}` };
  writeFileSync(`${kind}-image.published.json`, `${JSON.stringify(published, null, 2)}\n`);
  console.log(`Published tested ${kind}: ${published.image} (config ${receipt.configDigest})`);
  return published;
}

if (process.argv[1]?.endsWith('/publish-image.mjs')) await publish(process.argv[2]);
