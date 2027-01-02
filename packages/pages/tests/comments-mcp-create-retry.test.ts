import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createArtifactThreads, type ArtifactCreateCommand } from '../server/comments/artifact-create.ts';
import { findCommentTargets } from '../server/comments/artifact-create-targets.ts';

const releaseId = randomUUID();
const page = { principal: 'owner', releaseId, resource: { scope: { tenantId: 'site', workspaceId: 'personal:owner' },
  namespace: 'artifacts', kind: 'artifact', id: randomUUID() } };
const target = { id: 'intro', role: 'heading', text: 'Introduction' };
const original = '<h2 id=intro>Introduction</h2>';
const command: ArtifactCreateCommand = { idempotencyKey: 'key', comments: [{ text: 'Review this' }, { text: 'Verify this', target }] };

test('a release change before the first write refuses the entire batch', async () => {
  const result = await createArtifactThreads(page, command, {
    firstAnnotation: async () => undefined,
    html: async () => original,
    current: async () => randomUUID(),
    post: async () => assert.fail('the new version has not been checked'),
  });
  assert.deepEqual(result, { ok: false, code: 'page_changed' });
});

test('a partial batch resumes on its accepted release after the current release changes', async () => {
  type Annotation = { visualAnchors: { anchor: { renderVersion: string }; frame: { digest: string } }[] };
  const writes = new Map<string, object>();
  const store: Parameters<typeof createArtifactThreads>[2] = {
    async firstAnnotation(id) {
      const first = writes.get(id) as Annotation | undefined;
      const visual = first?.visualAnchors[0];
      return visual && { releaseId: visual.anchor.renderVersion, digest: visual.frame.digest };
    },
    html: async (id) => id === releaseId ? original : '<h2 id=intro>Changed</h2>',
    current: async () => current,
    async post(tail, key, content) {
      if (interrupted && tail === '/' && writes.size === 5) throw new Error('connection lost');
      if (writes.has(key)) assert.deepEqual(content, writes.get(key));
      else writes.set(key, content);
      return { hash: key };
    },
  };
  let current = releaseId;
  let interrupted = true;
  await assert.rejects(createArtifactThreads(page, command, store), /connection lost/);
  assert.equal(writes.size, 5);
  current = randomUUID();
  interrupted = false;
  const request = { ...page, releaseId: current };
  assert.deepEqual(await createArtifactThreads(request, { ...command, comments: command.comments.slice(0, 1) }, store),
    { ok: false, code: 'conflict' });
  const resumed = await createArtifactThreads(request, command, store);
  assert.equal(resumed.ok, true);
  assert.equal(writes.size, 6);
  assert.deepEqual(await createArtifactThreads(request, command, store), resumed);
  assert.equal(writes.size, 6);
});

test('a static target uses the reader label and CSS escaping rules', () => {
  assert.deepEqual(findCommentTargets('<p id="7-é.a">Read &amp; <strong>verify</strong><br>this.</p>',
    [{ id: '7-é.a', role: 'paragraph', text: 'Read & verify this.' }]),
  [{ id: '7-é.a', role: 'paragraph', text: 'Read & verify this.', path: '#\\37 -é\\.a' }]);
  assert.deepEqual(findCommentTargets(original + '<p id=intro>Different</p>', [target]), ['target_ambiguous']);
  assert.deepEqual(findCommentTargets('<div role=button>' + original + '</div>', [target]), ['target_unverifiable']);
  assert.deepEqual(findCommentTargets(original + '<script>document.body.replaceChildren()</script>', [target]), ['target_unverifiable']);
});
