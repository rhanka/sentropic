import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';

const remote = new URL('../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, remote), 'utf8');
const runtimeBase = 'ghcr.io/rhanka/base/node:26@sha256:5b1f222ce36091f57c82023e7c0b45ecdd24f28c72d40879e4f61c2f169ef5f5';
const buildBase = 'ghcr.io/rhanka/base/node-dev:26@sha256:11975b72663ddc26496810c2619c41b4cdd398ec5bade50847f222264242f2dd';

// One array of instructions per stage, continuation lines joined.
function stages(): string[][] {
  const instructions = read('Dockerfile').split(/\r?\n/u).filter((line) => !/^\s*#/u.test(line))
    .join('\n').replace(/\\\n\s*/gu, '').split('\n').map((line) => line.trim()).filter(Boolean);
  const found: string[][] = [];
  for (const line of instructions) {
    if (/^FROM\b/iu.test(line)) found.push([]);
    assert.ok(found.length > 0, 'no instruction precedes the first stage');
    found[found.length - 1].push(line);
  }
  return found;
}
const only = (stage: string[], pattern: RegExp) => stage.filter((line) => pattern.test(line));

test('Remote image builds and runs on the two mandated Node 26 bases', () => {
  const all = stages();
  assert.deepEqual(all.map(([from]) => from), [
    'FROM scratch AS candidates',
    'FROM ' + buildBase + ' AS build',
    'FROM ' + buildBase + ' AS dependencies',
    'FROM ' + runtimeBase,
  ]);
  const runtime = all.at(-1)!;
  // The runtime base has no shell: nothing runs there, and it stays non-root.
  assert.deepEqual(only(runtime, /^RUN\b/iu), []);
  assert.deepEqual(only(runtime, /^USER\b/iu), ['USER 65532']);
  assert.deepEqual(only(runtime, /^WORKDIR\b/iu), ['WORKDIR /app']);
  assert.deepEqual(all.slice(0, -1).flatMap((stage) => only(stage, /^USER\b/iu)), [], 'the build base is already non-root');
});

test('Remote image carries the built browser shell and production dependencies only', () => {
  const [, build, dependencies, runtime] = stages();
  assert.deepEqual(only(build, /^COPY packages\/site-header/u), ['COPY packages/site-header/src /site-header/src']);
  // The shell is built from the committed lock, never copied from a host.
  const { chatUiCandidate, chatUiSha256, siteDsSha256 } = JSON.parse(read('package.json')).config;
  assert.equal(chatUiCandidate, '1.4.1');
  assert.equal(chatUiSha256, 'de12de3c1dbe4dbbc8aee5789f4782e80607006544e564659eb5158e1baa5933');
  assert.equal(siteDsSha256, 'b975db9c6b7faa2d465c287274712f4f3151fbfe51b0d2fd370a4200408920de');
  const page = 'sentropic-chat-ui-' + chatUiCandidate + '.tgz';
  assert.deepEqual(only(build, /^COPY --from=/iu), [`COPY --from=candidates /page/${page} /page/site-ds.tgz /candidates/page/`]);
  assert.deepEqual(only(build, /^RUN\b/iu), [
    'RUN npm ci --ignore-scripts --no-audit --no-fund ' +
      `&& node -p "require('./package.json').config.chatUiSha256 + '  /candidates/page/${page}'" | sha256sum -c - ` +
      `&& node -p "require('./package.json').config.siteDsSha256 + '  /candidates/page/site-ds.tgz'" | sha256sum -c - ` +
      '&& mkdir -p node_modules/@sentropic/chat-ui node_modules/@sentropic/pane-design-system-svelte ' +
      '&& tar -xzf /candidates/page/site-ds.tgz -C node_modules/@sentropic/pane-design-system-svelte ' +
      `&& tar -xzf /candidates/page/${page} -C node_modules/@sentropic/chat-ui --strip-components=1 && node build.mjs`,
  ]);
  assert.deepEqual(only(dependencies, /^ENV\b/iu), ['ENV npm_config_omit=dev npm_config_ignore_scripts=true npm_config_replace_registry_host=never']);
  assert.deepEqual(only(dependencies, /^RUN\b/iu), [
    'RUN node /repo/scripts/ci/locked-consumer.mjs --loglevel=error /candidates/*.tgz ' +
      '&& node /repo/packages/remote/scripts/verify-packed-consumer.mjs /app /candidates/*.tgz',
  ]);
  assert.deepEqual(only(runtime, /^(?:COPY|ADD)\b/iu), [
    'COPY --from=dependencies /app/node_modules ./node_modules',
    'COPY --from=build /app/dist/ui ./dist/ui',
    'COPY packages/remote/package.json ./package.json',
    'COPY packages/remote/src ./src',
    'COPY packages/remote/deploy/sql ./deploy/sql',
  ], 'only dependencies, the shell, the manifest, the sources and the deploy SQL enter the image');
  // `REMOTE_UI_DIST_DIR` is unset in the manifests: the default must be the copied directory.
  assert.match(read('src/main.ts'), /env\.REMOTE_UI_DIST_DIR \?\? resolve\(process\.cwd\(\), 'dist\/ui'\)/u);

  const shipped = readdirSync(new URL('src/', remote), { recursive: true });
  assert.ok(shipped.every((path) => !/\.mmdb(?:$|\.)/iu.test(String(path))), 'no MMDB may be shipped');
});

test('Remote image context is an allowlist', () => {
  const rules = read('Dockerfile.dockerignore').split('\n').filter((line) => line && !line.startsWith('#'));
  assert.equal(rules[0], '*', 'everything is excluded first');
  assert.ok(rules.slice(1).every((rule) => rule.startsWith('!') && !rule.includes('*')), 'then exact inputs only');
  for (const input of ['packages/site-header/src', 'packages/remote/src', 'packages/remote/deploy/sql', 'packages/remote/package-lock.json']) {
    assert.ok(rules.includes('!' + input), input);
  }
});

test('Remote image layout contains every repo file read at module load (BLOCKER-1)', () => {
  const instructions = stages().at(-1)!;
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
      // Registry bootstrap pin. The image installs and verifies the sibling archive.
      if (name === '@sentropic/auth-hono') {
        assert.equal(version, '~0.19.2');
        assert.equal(lock.packages['node_modules/' + name].version, '0.19.2');
      } else if (name === '@sentropic/pane-design-system-svelte') {
        // The optional Cluster Mesh peer keeps its own 0.34 range. The page has a direct, exact alias.
        assert.equal(version, 'npm:@sentropic/design-system-svelte@0.75.1');
        const pane = lock.packages['node_modules/' + name];
        assert.equal(pane.name, '@sentropic/design-system-svelte');
        assert.equal(pane.version, '0.75.1');
      } else assert.equal(lock.packages['node_modules/' + name]?.version, version, name);
    }
  }
  for (const [path, entry] of Object.entries(lock.packages) as [string, { resolved: string; integrity: string }][]) {
    if (!path) continue;
    assert.match(entry.resolved, /^https:\/\/registry\.npmjs\.org\//u, path);
    assert.match(entry.integrity, /^sha512-[A-Za-z0-9+/]{86}==$/u, path);
  }
});
