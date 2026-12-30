import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const esbuild = require(process.env.ESBUILD_MODULE || 'esbuild');

test('forged-message-dropped: only the live extension sender in the granted main frame can talk to the worker', async () => {
  const { outputFiles } = await esbuild.build({ entryPoints: ['src/worker/sites.ts'], bundle: true, write: false, format: 'esm' });
  const { authorizedPage } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString('base64')}`);
  const origin = 'https://copilot.cloud.microsoft';
  const pattern = `${origin}/*`;
  const url = `${origin}/chat/synthetic`;
  const sender = { id: 'ours', origin, url, frameId: 0, documentId: 'document-a', tab: { id: 41, url } };
  assert.deepEqual(authorizedPage(sender, 'ours', pattern), { tabId: 41, address: url, documentId: 'document-a' });
  for (const invalid of [{ ...sender, id: 'other' }, { ...sender, frameId: 1 }, { ...sender, documentId: undefined },
    { ...sender, origin: 'https://fixture.invalid' }, { ...sender, tab: { id: 41, url: `${url}-next` } },
    { ...sender, url: 'https://copilot.cloud.microsoft:444/chat/synthetic' }]) {
    assert.equal(authorizedPage(invalid, 'ours', pattern), undefined);
  }
  assert.equal(authorizedPage(sender, 'ours', undefined), undefined);
});
