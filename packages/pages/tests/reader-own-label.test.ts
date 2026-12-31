// The own author's label: when /labels omits the own principal, the session
// account's display name fills in, so the avatar shows the initials of the
// name instead of the « Moi » / « You » pronoun. An e-mail is never a name.
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { CommentsContext } from '../shell/svelte/src/reader-comments.ts';

async function seededLabel(t: TestContext, labels: Record<string, string>, principalLabel?: string) {
  const storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true, value: { getItem: (key: string) => key === 'locale' ? 'fr' : null },
  });
  t.after(() => {
    if (storage) Object.defineProperty(globalThis, 'localStorage', storage);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });
  const { openReaderComments } = await import('../shell/svelte/src/reader-comments.ts');
  const scope = { tenantId: 'tenant', workspaceId: 'workspace' };
  const bodyCodec = { format: 'text', codecId: 'text', specDigest: 'digest', extensions: [] as readonly string[] };
  const ctx = { scope, releaseId: 'edition', principal: 'reader', principalLabel,
    resource: { scope, kind: 'page', id: 'page', namespace: 'pages' },
    attribution: {}, bodyCodec, canComment: true, lifecycle: true } as CommentsContext;
  const client = openReaderComments('page', 'edition', ctx);
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const json = (body: unknown) => Response.json(body);
  const seedResource = {
    records: [
      { kind: 'annotation-revision', annotationId: 'annotation-1', hash: 'annotation-hash', secondary: [],
        visualAnchors: [{ anchor: { kind: 'ui', resource: { scope, namespace: 'artifacts', kind: 'artifact', id: 'page' }, surfaceKey: 'root' } }] },
      { kind: 'thread-structure-revision', threadId: 'thread-seed', annotationId: 'annotation-1', hash: 'structure-hash' },
    ],
    nextCursor: null,
  };
  const seedComments = {
    records: [
      { kind: 'comment-revision', commentId: 'seed-1', threadId: 'thread-seed',
        body: { text: 'Seed', codec: bodyCodec }, hash: 'seed-hash',
        provenance: { registration: { principal: 'reader', registeredAt: 1000 } } },
    ],
    states: [{ author: 'reader', createdAt: 1000, editedAt: null }],
    nextCursor: null,
  };
  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.includes('/labels')) return json(labels);
    if (target.includes('/lifecycle')) return json({ records: [] });
    if (target.includes('by-resource')) return json(seedResource);
    return json(seedComments);
  };
  const rows = await client.list();
  return rows[0]?.authorship.author.displayLabel;
}

test('own label falls back to the session name, never to an e-mail', async t => {
  // /labels omits the own principal: the session name names the author, so
  // the avatar derives its initials from the name, not from « Moi ».
  assert.equal(await seededLabel(t, {}, 'Reader One'), 'Reader One');
  // An e-mail-shaped session name is no name: the pronoun fallback stays.
  assert.equal(await seededLabel(t, {}, 'reader@example.test'), 'Moi');
  // No session name at all: the pronoun fallback stays.
  assert.equal(await seededLabel(t, {}), 'Moi');
  // A server label still wins over the session name.
  assert.equal(await seededLabel(t, { reader: 'Server Name' }, 'Reader One'), 'Server Name');
  // An e-mail-shaped server label for oneself is never shown either.
  assert.equal(await seededLabel(t, { reader: 'reader@example.test' }, 'Reader One'), 'Reader One');
});
