import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';

const remote = new URL('../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, remote), 'utf8');
const pinnedBase = 'ghcr.io/rhanka/base/node:26@sha256:5b1f222ce36091f57c82023e7c0b45ecdd24f28c72d40879e4f61c2f169ef5f5';
const pinnedBuilder = 'node:22.22.1-alpine3.23@sha256:8094c002d08262dba12645a3b4a15cd6cd627d30bc782f53229a2ec13ee22a00';

test('Remote image uses the pinned base and installs the lockfile as a non-root user', () => {
  const instructions = read('Dockerfile').split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
  // Multi-stage: the rhanka base runtime carries only the Node binary (no
  // shell or npm), so the lockfile installs in a pinned builder stage and
  // only node_modules, app source and deploy SQL cross into the runtime.
  assert.deepEqual(instructions.filter((line) => /^FROM\b/iu.test(line)), [
    'FROM ' + pinnedBuilder + ' AS build',
    'FROM ' + pinnedBase,
  ]);
  assert.deepEqual(instructions.filter((line) => /^WORKDIR\b/iu.test(line)), ['WORKDIR /home/node', 'WORKDIR /app']);
  assert.deepEqual(instructions.filter((line) => /^USER\b/iu.test(line)), ['USER node', 'USER 65532']);
  assert.deepEqual(instructions.filter((line) => /^(?:COPY|ADD)\b/iu.test(line)), [
    'COPY --chown=node:node packages/remote/package.json packages/remote/package-lock.json ./',
    'COPY --from=build --chown=65532:65532 /home/node/node_modules ./node_modules',
    'COPY --chown=65532:65532 packages/remote/src ./src',
    'COPY --chown=65532:65532 packages/remote/deploy/sql ./deploy/sql',
  ], 'only the package inputs, app source and deploy SQL may enter the image');

  const run = instructions.filter((line) => /^RUN\b/iu.test(line));
  assert.deepEqual(run, [
    'RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund',
  ]);
  const [install] = run;
  assert.ok(instructions.indexOf('USER node') < instructions.indexOf(install));
  assert.ok(instructions.findIndex((line) => line.includes('package-lock.json')) < instructions.indexOf(install));

  const shipped = readdirSync(new URL('src/', remote), { recursive: true });
  assert.ok(shipped.every((path) => !/\.mmdb(?:$|\.)/iu.test(path)), 'no MMDB may be shipped');
});

test('Remote image layout contains every repo file read at module load (BLOCKER-1)', () => {
  const instructions = read('Dockerfile').split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
  // `COPY <src...> <dest>`: map each repo-relative source to its image-relative dest.
  const copies = instructions
    .filter((line) => /^COPY\b/iu.test(line))
    .map((line) => {
      const parts = line.split(/\s+/u).slice(1);
      const dest = parts[parts.length - 1];
      const sources = parts.slice(0, -1).filter((part) => !part.startsWith('--'));
      return { dest: dest.replace(/^\.\//u, ''), sources };
    });
  const destOf = (source: string): string | undefined =>
    copies.find(({ sources }) => sources.includes(source))?.dest.replace(/^\.\//u, '');
  // `src/server/step-up.ts` reads `../../deploy/sql/step-up-schema.sql` at
  // module load: the image must carry it at the same relative location or the
  // entrypoint crash-loops with ENOENT before reading any configuration.
  // Assert the destination mapping, not just the source: a COPY to a wrong
  // destination would otherwise pass.
  const ddl = 'packages/remote/deploy/sql/step-up-schema.sql';
  assert.equal(destOf('packages/remote/deploy/sql'), 'deploy/sql', 'deploy SQL must land at ./deploy/sql');
  assert.equal(destOf('packages/remote/src'), 'src', 'app source must land at ./src');
  const imagePath = 'deploy/sql/' + ddl.split('/').pop();
  assert.equal(imagePath, 'deploy/sql/step-up-schema.sql');
  // From the image loader `src/server/step-up.ts`, `../../deploy/sql/…`
  // resolves to exactly that path (up twice from `src/server/`).
  const fromLoader = 'src/server/../../deploy/sql/step-up-schema.sql'.split('/');
  const resolved: string[] = [];
  for (const part of fromLoader) {
    if (part === '..') resolved.pop();
    else if (part !== '.') resolved.push(part);
  }
  assert.equal(resolved.join('/'), imagePath);
  assert.ok(
    (() => { try { readFileSync(new URL('../deploy/sql/step-up-schema.sql', import.meta.url), 'utf8'); return true; } catch { return false; } })(),
    'deploy SQL must exist in the repo at the copied location',
  );
});

test('Remote package lock agrees with the manifest and pins package integrity', () => {
  const manifest = JSON.parse(read('package.json'));
  const lock = JSON.parse(read('package-lock.json'));
  assert.equal(lock.lockfileVersion, 3);
  assert.equal(lock.packages[''].name, manifest.name);
  assert.equal(lock.packages[''].version, manifest.version);
  for (const section of ['dependencies', 'devDependencies']) {
    assert.deepEqual(lock.packages[''][section], manifest[section]);
    for (const [name, version] of Object.entries(manifest[section])) {
      assert.equal(lock.packages['node_modules/' + name]?.version, version, name);
    }
  }
  for (const [path, entry] of Object.entries(lock.packages) as [string, { resolved: string; integrity: string }][]) {
    if (!path) continue;
    assert.match(entry.resolved, /^https:\/\/registry\.npmjs\.org\//u, path);
    assert.match(entry.integrity, /^sha512-[A-Za-z0-9+/]{86}==$/u, path);
  }
});
