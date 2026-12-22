#!/usr/bin/env node
// Publishes the joint image that this very job has built and tested, as
// ghcr.io/rhanka/sentropic-apps-remote:joint-<main commit>. Same rules as
// publish-remote-image.mjs; the Remote image and its tags are never touched.
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, rmSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { archiveConfigDigest } from './image-receipt.mjs';
import { publicImage } from './public-image.mjs';
import { assertConfig } from './publish-image.mjs';

const SHA256 = /^sha256:[a-f0-9]{64}$/;
const ARCHIVE = 'joint-image.tar';
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim();

export async function publishJoint(env = process.env, fetchImpl = fetch) {
  if (env.REGISTRY !== 'ghcr.io/rhanka') throw Error('Invalid public GHCR publication');
  if (env.GITHUB_REPOSITORY !== 'rhanka/sentropic') throw Error('Joint image publication is allowed from rhanka/sentropic only');
  if (env.GITHUB_EVENT_NAME !== 'push' || env.GITHUB_REF !== 'refs/heads/main') {
    throw Error('Joint image publication is allowed on push to main only');
  }
  const source = env.GITHUB_SHA ?? '';
  if (!/^[a-f0-9]{40}$/.test(source)) throw Error('Joint image publication requires a full main commit sha');
  const testedId = env.JOINT_TESTED_ID ?? '';
  if (!SHA256.test(testedId) || !env.JOINT_IMAGE) throw Error('Missing tested image identity');
  if (docker('image', 'inspect', env.JOINT_IMAGE, '--format', '{{.Id}}') !== testedId) {
    throw Error('The local image differs from the tested image');
  }
  // .Id may be a manifest digest: read the config digest from the saved bytes.
  docker('save', '-o', ARCHIVE, testedId);
  let configDigest;
  try { configDigest = archiveConfigDigest(ARCHIVE); } finally { rmSync(ARCHIVE, { force: true }); }

  const repository = `${env.REGISTRY}/sentropic-apps-remote`;
  const tag = `joint-${source}`;
  const target = `${repository}:${tag}`;
  const existing = spawnSync('docker', ['manifest', 'inspect', target], { encoding: 'utf8' });
  let status = 'published';
  if (existing.status === 0) {
    assertConfig(JSON.parse(existing.stdout), configDigest, `Immutable tag collision at ${target}`);
    status = 'already-published';
  } else {
    if (!/manifest unknown|no such manifest|manifest not found|NAME_UNKNOWN/i.test(existing.stderr)) {
      throw Error('Cannot establish registry tag identity');
    }
    docker('tag', testedId, target);
    docker('push', target);
  }
  assertConfig(JSON.parse(docker('manifest', 'inspect', target)), configDigest);
  const anonymous = await publicImage(target, fetchImpl);
  assertConfig(anonymous.manifest, configDigest);
  const digest = docker('buildx', 'imagetools', 'inspect', target).match(/^Digest:\s+(sha256:[a-f0-9]{64})$/m)?.[1];
  if (!digest) throw Error('Missing published manifest digest');
  if (anonymous.digest !== digest) throw Error('Anonymous registry digest differs from published manifest');

  const image = `${repository}@${digest}`;
  const published = { kind: 'joint', source, status, tag, digest, image, configDigest, testedId, runId: env.GITHUB_RUN_ID ?? null };
  writeFileSync('joint-image.published.json', `${JSON.stringify(published, null, 2)}\n`);
  const line = `Joint image (${status}): \`${image}\` (tag \`${tag}\`, config \`${configDigest}\`)`;
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${line}\n`);
  console.log(line);
  return published;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await publishJoint();
