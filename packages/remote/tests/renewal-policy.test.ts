import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renewalRefusal } from '../src/server/enrollment-store.ts';

// §2: an approved key that this process does not deny, against the control row
// read under its share lock. Independent denials come before availability.
const fp = 'a'.repeat(64);
const healthy = { killed: false, quarantined: false, revoked_node_fingerprints: [] as string[] };
const cases: Array<[string, Record<string, unknown> | undefined, boolean, 403 | 503 | undefined]> = [
  ['healthy row', healthy, true, undefined],
  ['missing row', undefined, true, 503],
  ['missing row while renewal is paused', undefined, false, 503],
  ['site stop', { ...healthy, killed: true }, true, 503],
  ['renewal paused', healthy, false, 503],
  ['quarantine', { ...healthy, quarantined: true }, true, 403],
  ['quarantine during a stop', { ...healthy, killed: true, quarantined: true }, true, 403],
  ['malformed ban list', { ...healthy, revoked_node_fingerprints: null }, true, 403],
  ['banned key', { ...healthy, revoked_node_fingerprints: ['b'.repeat(64), fp] }, true, 403],
  ['banned key during a stop', { ...healthy, killed: true, revoked_node_fingerprints: [fp] }, true, 403],
  ['banned key while renewal is paused', { ...healthy, revoked_node_fingerprints: [fp] }, false, 403],
  ['other key banned', { ...healthy, revoked_node_fingerprints: ['b'.repeat(64)] }, true, undefined],
];

for (const [label, control, renewable, status] of cases) {
  test(`renewal policy: ${label} gives ${status ?? 'the mesh handler'}`, async () => {
    const reply = renewalRefusal(fp, control, () => renewable);
    if (status === undefined) {
      assert.equal(reply, undefined);
      return;
    }
    assert.equal(reply?.status, status);
    if (status === 403) {
      assert.deepEqual(await reply!.json(), { code: 'refresh-refused' });
      assert.equal(reply!.headers.get('retry-after'), null);
    } else {
      assert.deepEqual(await reply!.json(), { code: 'refresh-unavailable', retryable: true, retryAfterSec: 5 });
      assert.equal(reply!.headers.get('retry-after'), '5');
    }
  });
}
