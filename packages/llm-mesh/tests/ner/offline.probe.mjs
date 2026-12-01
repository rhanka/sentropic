// S00 offline probe: runs inside a --network none container with :ro fixture mounts.
// Verifies the golden fixture, the read-only mount and the denied network.
import { strict as assert } from 'node:assert';
import fs from 'node:fs';

const fixture = JSON.parse(fs.readFileSync('/fixtures/offline.json', 'utf8'));
assert.equal(fixture.hello, 'ner-offline');

let readonly = false;
try {
  fs.writeFileSync('/fixtures/_write-test', 'x');
} catch (e) {
  readonly = e.code === 'EROFS' || e.code === 'EACCES';
}
assert.ok(readonly, 'fixture mount must be read-only');

let denied = false;
try {
  await fetch('https://registry.npmjs.org/', { signal: AbortSignal.timeout(10000) });
} catch {
  denied = true;
}
assert.ok(denied, 'network must be denied');

console.log('ner-offline: OK (pinned, network-denied, fixtures read-only)');
