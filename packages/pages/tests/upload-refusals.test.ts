import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bundleMessage, sitePages } from '../shell/svelte/src/api.ts';

test('upload screens use the same localized reason and keep the original path', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    code: 'invalid_bundle', reason: 'file-size', path: 'assets/plan.png', message: 'A file can be up to 32 MiB.',
  }, { status: 400 }));
  const file = new File(['placeholder'], 'site.zip');
  for (const [language, message] of [
    ['en', 'File too large: assets/plan.png (32 MB maximum)'],
    ['fr', 'Fichier trop lourd : assets/plan.png (32 Mo au plus)'],
  ]) {
    await assert.rejects(sitePages.publish('Site', file, 'key', undefined, language), { message });
  }
  assert.equal(bundleMessage({ reason: 'no-index', path: null }, 'fr'), 'Il manque index.html à la racine du ZIP');
  assert.equal(bundleMessage({ reason: 'file-path', path: 'a%b.png' }, 'fr'), 'Nom de fichier refusé : a%b.png');
});
