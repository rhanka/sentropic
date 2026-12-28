import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';

assert.match(process.version, /^v24\./);
assert.notEqual(process.getuid(), 0);
assert.equal(process.cwd(), '/workspace/api');
const root = '/workspace/host';
const main = root + '/main.mjs';
let bytes = 0;
let gzip = 0;
for (const name of readdirSync(root, { recursive: true })) {
  if (name === 'assets' || name.startsWith('assets/') || ['lib', 'lib/src', 'lib/src/chunks'].includes(name)) continue;
  assert.match(name, /\.mjs$/);
  const code = readFileSync(root + '/' + name);
  assert.doesNotMatch(code.toString(), /registerHooks/);
  bytes += code.length;
  gzip += gzipSync(code).length;
}
console.log(`Instance bundle: ${bytes} bytes, ${gzip} bytes gzipped per file`);

function refuses(args, message) {
  const result = spawnSync(process.execPath, [main, ...args], { encoding: 'utf8', timeout: 5000 });
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stderr.trim(), message);
  assert.equal(result.stdout, '');
}
const usage = 'usage: serve --config <file> | worker --config <file> --slot <id>';
for (const file of ['pages/agent.js', 'pages/shell.js', 'pages/0001_ledger.sql', 'storage/postgres/manifest.json',
  'remote/ui/index.html', 'remote/ui/auth/step-up/done.html', 'remote/step-up-schema.sql'])
  assert.ok(readFileSync(root + '/assets/' + file).length);
refuses([], usage);
refuses(['worker', '--config', 'package.json'], usage);
refuses(['worker', '--config', '/missing-config', '--slot', 'reader'], 'cannot read config');
refuses(['migrate', '--config', 'package.json'], usage);
refuses(['serve', '--config', '/missing-config'], 'cannot read config');
refuses(['serve', '--config', main], 'invalid JSON');
refuses(['serve', '--config', 'package.json'], 'invalid config.instance');
