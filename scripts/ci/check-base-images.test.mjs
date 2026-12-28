import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  checkBaseImages,
  EXCLUDED_FIXTURE_DOCKERFILES,
  listTrackedDockerfiles,
} from './check-base-images.mjs';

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

test('joins backslash-continued FROM lines and rejects tag-only refs', () => {
  const errors = checkBaseImages(
    {
      'a/Dockerfile': [
        'FROM node:24-alpine \\',
        '  AS build',
      ].join('\n'),
      'b/Dockerfile': [
        'FROM node:24-\\',
        '# comment inside continuation',
        'alpine AS build',
      ].join('\n'),
      'c/Dockerfile': `FROM ghcr.io/rhanka/base/node:26@${D1} \\\n`,
    },
    [],
  );
  assert.equal(errors.length, 3);
  assert.match(errors[0], /^a\/Dockerfile:1: tag-only or unpinned FROM node:24-alpine$/);
  assert.match(errors[1], /^b\/Dockerfile:1: tag-only or unpinned FROM node:24-alpine$/);
  assert.match(errors[2], /^c\/Dockerfile:1: unparseable FROM instruction \(dangling line continuation\)/);
});

test('fails closed on unparseable FROM instructions and non-backslash escape directives', () => {
  const errors = checkBaseImages(
    {
      'a/Dockerfile': `FROM ghcr.io/rhanka/base/node:26@${D1} AS build # trailing comment\n`,
      'b/Dockerfile': 'FROM\n',
      'c/Dockerfile': `FROM ghcr.io/rhanka/base/node:26@${D1} extra token\n`,
      'd/Dockerfile': '# escape=`\nFROM node:24-alpine `\n  AS build\n',
    },
    [],
  );
  assert.equal(errors.length, 4);
  assert.match(errors[0], /^a\/Dockerfile:1: unparseable FROM instruction/);
  assert.match(errors[1], /^b\/Dockerfile:1: unparseable FROM instruction/);
  assert.match(errors[2], /^c\/Dockerfile:1: unparseable FROM instruction/);
  assert.match(errors[3], /^d\/Dockerfile:1: unsupported escape directive/);
});

test('applies Docker-accurate ARG scoping (global ARGs before first FROM only)', () => {
  const errors = checkBaseImages(
    {
      'stage-only/Dockerfile': [
        `FROM ghcr.io/rhanka/base/node-dev:26@${D1} AS first`,
        `ARG LATE_BASE=ghcr.io/rhanka/base/node:26@${D2}`,
        'FROM ${LATE_BASE} AS second',
      ].join('\n'),
      'shadow-ignored/Dockerfile': [
        `ARG BASE_IMAGE=ghcr.io/rhanka/base/node-dev:26@${D1}`,
        'FROM ${BASE_IMAGE} AS first',
        'ARG BASE_IMAGE=node:24-alpine',
        'FROM ${BASE_IMAGE} AS second',
      ].join('\n'),
      'bad-global-arg/Dockerfile': [
        'ARG',
        `FROM ghcr.io/rhanka/base/node-dev:26@${D1} AS first`,
      ].join('\n'),
    },
    [],
  );
  assert.equal(errors.length, 2);
  assert.match(errors[0], /^bad-global-arg\/Dockerfile:1: unparseable global ARG instruction/);
  assert.match(errors[1], /^stage-only\/Dockerfile:3: unresolved ARG in FROM \$\{LATE_BASE\}$/);
});

test('excludes only explicit fixture Dockerfile paths, not arbitrary tests/fixtures paths', () => {
  const previous = process.env.BASE_IMAGES_DOCKERFILES;
  try {
    process.env.BASE_IMAGES_DOCKERFILES = [
      'packages/remote/tests/fixtures/pipeline/green/Dockerfile',
      'packages/remote/tests/fixtures/pipeline/unpinned-dockerfile/Dockerfile',
      'packages/remote/tests/fixtures/pipeline/uv-command/Dockerfile',
      'apps/sneaky/tests/fixtures/Dockerfile',
      'packages/remote/Dockerfile.dockerignore',
      'api/Dockerfile',
    ].join('\n');
    const files = listTrackedDockerfiles();
    assert.deepEqual(files, ['api/Dockerfile', 'apps/sneaky/tests/fixtures/Dockerfile']);
    assert.equal(EXCLUDED_FIXTURE_DOCKERFILES.size, 3);
  } finally {
    if (previous === undefined) delete process.env.BASE_IMAGES_DOCKERFILES;
    else process.env.BASE_IMAGES_DOCKERFILES = previous;
  }
});

test('allowlist entries declare owner, removalPr, and reason', () => {
  const allowlist = JSON.parse(readFileSync('scripts/ci/base-images-allowlist.json', 'utf8'));
  assert.ok(Array.isArray(allowlist.entries) && allowlist.entries.length > 0);
  for (const entry of allowlist.entries) {
    assert.ok(typeof entry.owner === 'string' && entry.owner.trim().length > 0, `missing owner on ${entry.file}:${entry.stage}`);
    assert.ok(typeof entry.removalPr === 'string' && entry.removalPr.trim().length > 0, `missing removalPr on ${entry.file}:${entry.stage}`);
    assert.ok(typeof entry.reason === 'string' && entry.reason.trim().length > 0, `missing reason on ${entry.file}:${entry.stage}`);
  }
});

test('current repository Dockerfiles satisfy base-image guard', () => {
  const allowlist = JSON.parse(readFileSync('scripts/ci/base-images-allowlist.json', 'utf8'));
  const dockerfiles = {};
  for (const file of listTrackedDockerfiles()) {
    dockerfiles[file] = readFileSync(file, 'utf8');
  }
  assert.deepEqual(checkBaseImages(dockerfiles, allowlist.entries), []);
});

const pin = readFileSync('apps/joint/Dockerfile', 'utf8');
const pinned = pin.match(/^FROM ghcr\.io\/rhanka\/sentropic-apps-remote@(sha256:[a-f0-9]{64})$/m)[1];
const source = pin.match(/^# Published by the CI of main ([a-f0-9]{40})\.$/m)[1];

/** Runs the pairing rule with a fake registry and a fake `git` that write down their calls. */
function pairing({ dockerfile = pin, registry = `echo 'Digest:    ${pinned}'`, fetched = 0 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'joint-pin-'));
  try {
    const log = `echo "$(basename "$0") $*" >> '${dir}/calls'`;
    writeFileSync(join(dir, 'Dockerfile'), dockerfile);
    writeFileSync(join(dir, 'docker'), `#!/bin/sh\n${log}\n${registry}\n`, { mode: 0o755 });
    writeFileSync(join(dir, 'git'), `#!/bin/sh\n${log}\ncase "$*" in *fetch*) exit ${fetched} ;; esac\n`, { mode: 0o755 });
    const { status, stderr } = spawnSync('sh', ['apps/joint/tests/image/fixtures/remote-source.sh', join(dir, 'Dockerfile'), join(dir, 'source')],
      { encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
    return { status, stderr, calls: existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8') : '' };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('should drive the pinned Remote image with the browser gate of the commit that published it', () => {
  const { status, stderr, calls } = pairing();
  assert.equal(status, 0, stderr);
  assert.match(calls, new RegExp(`inspect ghcr\\.io/rhanka/sentropic-apps-remote:${source}\n`));
  assert.match(calls, new RegExp(`fetch .*https://github\\.com/rhanka/sentropic\\.git ${source}\n(?:.*\n)*.*checkout .*${source}\n`));
});

test('should refuse a commit and a digest that do not belong together, and a commit it cannot fetch', () => {
  const otherDigest = `sha256:${'0'.repeat(64)}`;
  for (const [change, message] of [[{ registry: `echo 'Digest:    ${otherDigest}'` }, /change both together/],
    [{ dockerfile: pin.replace(pinned, otherDigest) }, /change both together/], [{ registry: 'exit 1' }, /gives no Remote image/],
    [{ registry: ':' }, /change both together/], [{ dockerfile: pin.replace(source, source.slice(0, 9)) }, /one full commit/],
    [{ dockerfile: pin.replace(pinned, 'latest') }, /by digest/]]) {
    const { status, stderr, calls } = pairing(change);
    assert.equal(status, 1, String(message));
    assert.match(stderr, message);
    assert.doesNotMatch(calls, /git/, 'nothing is fetched for a wrong pair');
  }
  const { status, stderr, calls } = pairing({ fetched: 1 });
  assert.equal(status, 1);
  assert.match(stderr, /cannot fetch/);
  assert.doesNotMatch(calls, /checkout/);
});
