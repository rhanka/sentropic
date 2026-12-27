// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const [base, image] = process.argv.slice(2);
const run = (program, args) => execFileSync(program, args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
const inspect = (ref) => JSON.parse(run('docker', ['image', 'inspect', ref]))[0];
const baseLayers = inspect(base).RootFS.Layers;
const candidate = inspect(image);
const { RootFS: { Layers: imageLayers }, Config: { Entrypoint, Cmd, User, Env } } = candidate;
assert.ok(baseLayers.length > 0 && imageLayers.length > baseLayers.length);
assert.deepEqual(imageLayers.slice(0, baseLayers.length), baseLayers);
assert.deepEqual({ Entrypoint, Cmd, User }, {
  Entrypoint: ['/usr/bin/node'], Cmd: ['--max-old-space-size=128', '/srv/games/main.mjs'], User: '65532:65532',
});
assert.deepEqual(Env, inspect(base).Config.Env);

const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
const dependencyRoots = Object.entries(lock.packages)
  .filter(([path, entry]) => path.startsWith('node_modules/') && !entry.dev)
  .map(([path]) => `srv/games/${path}`);
const imageDirs = new Set(['srv', 'srv/games', 'srv/games/node_modules']);
for (const root of dependencyRoots) imageDirs.add(root.slice(0, root.lastIndexOf('/')));
const bundle = 'srv/games/main.mjs';
const allowed = (path) => !/(^|\/)(?:\.\.|\.wh\.[^/]*|\.env(?:\.[^/]*)?|\.npmrc|credentials|[^/]+\.(?:pem|key))(?=\/|$)/iu.test(path)
  && (imageDirs.has(path) || path === bundle || path === 'srv/games/node_modules/.package-lock.json'
    || dependencyRoots.some((root) => path === root || path.startsWith(root + '/')));
assert.ok(allowed(bundle));
for (const marker of ['app/src/main.ts', 'srv/pages/dist/shell.js', 'srv/games/node_modules/hono/.env',
  'srv/games/node_modules/.bin', 'srv/games/node_modules/@esbuild']) {
  assert.equal(allowed(marker), false);
}

const dir = mkdtempSync(join(tmpdir(), 'games-layers-'));
try {
  const archive = join(dir, 'image.tar');
  run('docker', ['image', 'save', '--output', archive, image]);
  const manifest = JSON.parse(run('tar', ['-xOf', archive, 'manifest.json']));
  assert.equal(manifest.length, 1);
  const layers = manifest[0].Layers;
  assert.equal(layers.length, imageLayers.length);
  const entries = new Set();
  // Every added layer is checked, including paths later removed or replaced.
  for (const layer of layers.slice(baseLayers.length)) {
    const layerPath = join(dir, 'layer.tar');
    const fd = openSync(layerPath, 'w');
    try {
      execFileSync('tar', ['-xOf', archive, layer], { stdio: ['ignore', fd, 'inherit'] });
    } finally {
      closeSync(fd);
    }
    const listing = run('tar', ['-tf', layerPath]);
    for (const path of listing.trimEnd().split('\n').map((path) => path.replace(/^\.\//u, '').replace(/\/$/u, ''))) {
      if (path === '' || path === '.') continue;
      assert.ok(allowed(path), `Unexpected path in a standalone Games layer: ${JSON.stringify(path)}`);
      entries.add(path);
    }
  }
  assert.ok(entries.has(bundle));
  for (const name of Object.keys(lock.packages[''].dependencies)) {
    assert.ok(entries.has(`srv/games/node_modules/${name}/package.json`), `Missing ${name}`);
  }
  console.log(`Games image layer isolation passed for ${candidate.Id}`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
