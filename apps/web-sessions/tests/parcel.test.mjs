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

test('the packaged guide covers both browsers and keeps checksum verification optional', async () => {
  const guide = await readFile('INSTALL.fr.md', 'utf8');
  assert.equal(guide, await readFile('sessions-ia/INSTALL.fr.md', 'utf8'));
  const [install, checksum, ...laterSections] = guide.split('\n## Vérification facultative du ZIP');
  assert.match(install, /Charger décompressé.*Charger l.extension non empaquetée/);
  assert.match(install, /Lire et modifier vos données sur/);
  assert.match(install, /hors de OneDrive/);
  assert.doesNotMatch(install, /PowerShell|Get-FileHash/);
  assert.equal(laterSections.length, 0);
  assert.match(checksum, /PowerShell[\s\S]*Get-FileHash -Algorithm SHA256 -LiteralPath[\s\S]*Hash/);
  assert.doesNotMatch(checksum, /\n## /);
});
