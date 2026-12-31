import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

const chatUiVersion = JSON.parse(readFileSync('packages/chat-ui/package.json')).version;

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'chat-ui-image-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const write = (file, data) => {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), data);
  };
  return { cwd, write };
}

test('the server consumes the checked local package and each screen has one locked Svelte', () => {
  const dockerfile = readFileSync('api/Dockerfile', 'utf8');
  assert.doesNotMatch(dockerfile, /@sentropic\/chat-ui(?:@|\/-\/)|chat-ui-\S*\.tgz/);
  assert.match(dockerfile, /COPY packages\/chat-ui\/src /);
  assert.match(dockerfile, /--mount=type=bind,from=screen-deps,source=\/workspace\/packages\/remote\/node_modules,target=\/tmp\/chat-ui-pane\/node_modules/);
  assert.match(dockerfile, /COPY packages\/remote\/package\.json \.\.\/remote\/\nRUN [^]*?node scripts\/build-pane\.mjs /);
  assert.match(dockerfile, /COPY --from=chat-ui-pack \/checked-chat-ui \.\/packages\/remote\/node_modules\/@sentropic\/chat-ui/);
  for (const screen of ['remote', 'pages']) {
    const dir = join('packages', screen);
    const { devDependencies } = JSON.parse(readFileSync(join(dir, 'package.json')));
    const { packages } = JSON.parse(readFileSync(join(dir, 'package-lock.json')));
    const runtimes = Object.keys(packages).filter(path => /(^|\/)node_modules\/svelte$/.test(path));
    assert.deepEqual(runtimes, ['node_modules/svelte'], screen);
    assert.equal(packages[runtimes[0]].version, devDependencies.svelte, screen);
    assert.ok(!Object.keys(packages).some(path => path.endsWith('node_modules/@sentropic/chat-ui')), screen);
  }
});

test('API_VERSION changes on each chat-ui input and ignores local build output', t => {
  // Run the actual hash pipeline in a tiny tree, without evaluating the rest of the Makefile.
  const { cwd, write } = fixture(t);
  const [, command, inputs] = readFileSync('Makefile', 'utf8').match(/^export API_VERSION\s+\?= \$\(shell (echo "([^"]+)" .*)\)$/m);
  for (const input of inputs.split(' ')) {
    if (statSync(input).isDirectory()) mkdirSync(join(cwd, input), { recursive: true });
    else write(input, '');
  }
  const version = () => execFileSync('sh', ['-ec', command], { cwd, encoding: 'utf8' }).trim();
  const before = version();
  assert.match(before, /^[a-f0-9]{6}$/);
  for (const file of [
    'packages/chat-ui/src/pane/index.ts', 'packages/chat-ui/package.json', 'packages/chat-ui/README.md',
    'packages/chat-ui/scripts/build-pane.mjs', 'packages/remote/package-lock.json',
    'scripts/ci/locked-tools.mjs', 'scripts/ci/tool-locks.json', 'scripts/ci/publishable-manifests.mjs',
    'scripts/ci/chat-ui-dist.sh', 'scripts/ci/remote-chat-ui.mjs',
  ]) {
    write(file, 'changed');
    assert.notEqual(version(), before, file);
    write(file, '');
  }
  for (const file of ['dist/index.js', '.svelte-kit/__package__/index.js', 'node_modules/svelte/index.js', 'local.tgz']) {
    write('packages/chat-ui/' + file, 'generated');
  }
  assert.equal(version(), before);
});

function candidate(t, version) {
  const { cwd, write } = fixture(t);
  const name = '@sentropic/chat-ui';
  write('source.json', JSON.stringify({ name, version }));
  const pack = (overrides = {}) => {
    write('package/package.json', JSON.stringify({ name, version, main: './dist/index.js', ...overrides }));
    for (const file of ['index.js', 'theme/chat-ui.css', 'pane/pane.js', 'pane/pane.css']) write('package/dist/' + file, file);
    const archive = execFileSync('tar', ['-czf', '-', 'package'], { cwd });
    write('page/chat-ui.tgz', archive);
    const chatUiSha256 = createHash('sha256').update(archive).digest('hex');
    write('remote.json', JSON.stringify({ config: { chatUiCandidate: version, chatUiSha256 } }));
  };
  const target = 'packages/remote/node_modules/@sentropic/chat-ui';
  const install = () => spawnSync(process.execPath, [join(process.cwd(), 'scripts/ci/remote-chat-ui.mjs'),
    'source.json', 'remote.json', 'page', target], { cwd, encoding: 'utf8' });
  return { cwd, write, pack, target, install };
}

test('Remote accepts a guarded dist archive at the checkout version, including an unpublished version', t => {
  for (const expected of [chatUiVersion, '9.99.0']) {
    const { cwd, pack, install, target } = candidate(t, expected);
    pack();
    const result = install();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(readFileSync(join(cwd, target, 'package.json'))).version, expected);
    assert.equal(readFileSync(join(cwd, target, 'dist/pane/pane.js'), 'utf8'), 'pane/pane.js');
  }
});

test('Remote refuses tampering, stale pins, wrong package identities and bundled dependencies', t => {
  const { pack, write, install } = candidate(t, chatUiVersion);
  pack();
  write('page/chat-ui.tgz', 'tampered');
  assert.match(install().stderr, /SHA-256/);
  for (const change of [{ name: 'other' }, { version: '1.0.0' }, { main: './src/index.ts' }]) {
    pack(change);
    assert.match(install().stderr, /Expected the dist package/);
  }
  write('package/node_modules/svelte/index.js', 'second runtime');
  pack();
  assert.match(install().stderr, /dependencies/);
  write('source.json', JSON.stringify({ name: '@sentropic/chat-ui', version: '2.0.0' }));
  assert.match(install().stderr, /Remote expects/);
});
