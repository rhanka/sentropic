import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { checkBaseImages, listTrackedDockerfiles } from './check-base-images.mjs';

const D1 = 'sha256:' + 'a'.repeat(64);
const D2 = 'sha256:' + 'b'.repeat(64);

test('accepts digest-pinned rhanka bases, stage aliases, scratch, and allowlisted non-rhanka FROM', () => {
  const errors = checkBaseImages(
    {
      'api/Dockerfile': [
        `FROM ghcr.io/rhanka/base/node-dev:26@${D1} AS build`,
        `FROM golang:1.26.12-alpine3.24@${D2} AS ci-esbuild`,
        'FROM build AS runtime',
        'FROM scratch AS out',
      ].join('\n'),
    },
    [{ file: 'api/Dockerfile', stage: 'ci-esbuild', image: 'golang:1.26.12-alpine3.24', reason: 'test' }],
  );
  assert.deepEqual(errors, []);
});

test('rejects tag-only base refs', () => {
  const errors = checkBaseImages({ 'app/Dockerfile': 'FROM node:24-alpine AS build\n' }, []);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /tag-only or unpinned/);
});

test('rejects conflicting digests for the same image', () => {
  const errors = checkBaseImages(
    {
      'a/Dockerfile': `FROM ghcr.io/rhanka/base/node:26@${D1}\n`,
      'b/Dockerfile': `FROM ghcr.io/rhanka/base/node:26@${D2}\n`,
    },
    [],
  );
  assert.equal(errors.length, 1);
  assert.match(errors[0], /conflicting digest/);
});

test('rejects non-rhanka FROM outside the allowlist', () => {
  const errors = checkBaseImages({ 'app/Dockerfile': `FROM node:24-alpine@${D1} AS build\n` }, []);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /not allowlisted/);
});

test('rejects unresolved ARG in FROM', () => {
  const errors = checkBaseImages({ 'app/Dockerfile': 'FROM ${MISSING_BASE} AS build\n' }, []);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /unresolved ARG/);
});

test('resolves ARG defaults including platform flags', () => {
  const errors = checkBaseImages(
    {
      'app/Dockerfile': [
        `ARG BASE_IMAGE=ghcr.io/rhanka/base/node-dev:26@${D1}`,
        'FROM --platform=linux/amd64 ${BASE_IMAGE} AS build',
      ].join('\n'),
    },
    [],
  );
  assert.deepEqual(errors, []);
});

test('current repository Dockerfiles satisfy base-image guard', () => {
  const allowlist = JSON.parse(readFileSync('scripts/ci/base-images-allowlist.json', 'utf8'));
  const dockerfiles = {};
  for (const file of listTrackedDockerfiles()) {
    dockerfiles[file] = readFileSync(file, 'utf8');
  }
  assert.deepEqual(checkBaseImages(dockerfiles, allowlist.entries), []);
});
