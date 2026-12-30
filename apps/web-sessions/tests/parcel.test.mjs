import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

test('altered-package: the recorded checksum detects a changed archive', async () => {
  const version = JSON.parse(await readFile('sessions-ia/manifest.json', 'utf8')).version;
  const archive = `sessions-ia-${version}.zip`;
  const [checksum, name] = (await readFile('SHA256SUMS', 'utf8')).split('\n')[0].split('  ');
  const data = await readFile(archive);
  const digest = value => createHash('sha256').update(value).digest('hex');
  assert.equal(name, archive);
  assert.equal(digest(data), checksum);
  data[0] ^= 1;
  assert.notEqual(digest(data), checksum);
});
