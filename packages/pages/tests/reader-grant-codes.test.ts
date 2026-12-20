import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readerGrantResponse } from '../server/router.ts';

// M1 witness: every v1 consent-grant outcome reaches the client (and the
// structured log) with its own code. `page_not_found` used to collapse to
// the generic `not_found` here.
test('v1 consent-grant outcomes map to distinct status+code pairs', async () => {
  const read = async (result: Parameters<typeof readerGrantResponse>[0]) => {
    const response = readerGrantResponse(result);
    const code = response.status === 204 ? undefined : (await response.json() as { code: string }).code;
    return [response.status, code] as const;
  };
  assert.deepEqual(await read('granted'), [204, undefined]);
  assert.deepEqual(await read('page_not_found'), [404, 'page_not_found']);
  assert.deepEqual(await read('release_not_visible'), [409, 'release_not_visible']);
  assert.deepEqual(await read('release_mismatch'), [403, 'release_mismatch']);
});
