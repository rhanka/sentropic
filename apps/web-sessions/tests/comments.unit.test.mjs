import assert from 'node:assert/strict';
import { test } from 'node:test';
import { onPage } from './page-fixture.mjs';

test('page comments are bundled in order with their selected passage or the whole page', async () => {
  const message = await onPage('', ['viewer/compose'], () => fixture.composeComments('First\nSecond', [
    { body: 'Check the figures', target: {} },
    { body: 'Clarify this line', target: { sectionKey: '6:12' } },
  ], { page: 'Page comments', whole: 'Whole page' }));
  assert.equal(message, 'Page comments\n\nWhole page\nCheck the figures\n\n> Second\nClarify this line');
});

test('page comments match the shared store for add, target and thread scoping, get and deletion', async () => {
  const result = await onPage('', ['store/comments', '../../../packages/comments/src/in-memory'], async () => {
    let id = 0;
    const tenant = fixture.commentOwner;
    const input = { tenant, body: 'A whole page comment', author: { id: 'owner' }, target: { kind: 'artifact', id: 'page' } };
    const use = async store => {
      const root = await store.add(tenant, input);
      await store.add(tenant, { ...input, body: 'A passage', target: { ...input.target, sectionKey: '0:4' }, threadId: root.threadId });
      const all = await store.listByTarget(tenant, input.target);
      const passage = await store.listByTarget(tenant, { ...input.target, sectionKey: '0:4' });
      const hidden = await store.get({ ...tenant, tenantId: 'other' }, root.id);
      await store.delete(tenant, root.id);
      return { all, passage, hidden, deleted: await store.get(tenant, root.id) };
    };
    const local = await use(fixture.createPageComments(() => 2000, () => String(++id)));
    id = 0;
    const reference = await use(new fixture.InMemoryCommentStore({ now: () => new Date(2000), generateId: () => String(++id) }));
    return [JSON.stringify(local), JSON.stringify(reference)];
  }, () => {
    let saved = '{}';
    window.chrome = { storage: { local: { get: async () => JSON.parse(saved), set: async value => { saved = JSON.stringify(value); } } } };
    Object.defineProperty(navigator, 'locks', { value: { request: (_name, run) => run() } });
  });
  assert.deepEqual(JSON.parse(result[0]), JSON.parse(result[1]));
});
