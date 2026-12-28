import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAnnotationRevision } from '@sentropic/comments';
import { COMMENTS_CAPACITY, readerJson } from '../server/comments/comments.ts';
import { ATTRIBUTION, BODY_CODEC, validateD1Creation } from '../server/comments/validate-d12.ts';
const scope = { tenantId: 'pages-preprod', workspaceId: `personal:${'a'.repeat(64)}` };
const pageId = '11111111-1111-4111-8111-111111111111';
const releaseId = '22222222-2222-4222-8222-222222222222';
const sib = '44444444-4444-4444-8444-444444444444';
const ctx = { scope, pageId, releaseId };
const PAGE = { scope, namespace: 'artifacts', kind: 'artifact', id: pageId };
const SRC = { variant: 'observed', sourceVersion: releaseId, evidence: 'reader-consent' };
const base = (): Record<string, unknown> => ({ annotationId: '33333333-3333-4333-8333-333333333333', primary: { resource: PAGE, source: SRC }, secondary: [], visualAnchors: [{ anchor: { kind: 'ui', resource: PAGE, source: SRC, surfaceKey: 's1', renderVersion: releaseId }, frame: { width: 800, height: 600, digest: 'd' }, shape: { kind: 'box', x: 0, y: 0, width: 100000, height: 100000 }, shapeId: 'pick' }], body: { text: 'pin', codec: { ...BODY_CODEC, extensions: [...BODY_CODEC.extensions] } }, provenance: { attribution: { ...ATTRIBUTION } } });
const canon = (c: Record<string, unknown>): string => createAnnotationRevision(null, { scope, ...c, provenance: { ...(c.provenance as object), registration: { principal: 'b'.repeat(64), registeredAt: 1717000000123 } } } as never, COMMENTS_CAPACITY).hash;
test('valid annotation passes D12', () => {
  assert.equal(BODY_CODEC.specDigest, 'd95074f7f1d985e67088a49cc60808997bbc8b54c430ed2f25c43448f43f7fa5');
  validateD1Creation('annotation', base(), ctx);
});
test('W-M2-1 through W-M2-5 annotation deviants are refused', () => {
  const sibRes = { scope, namespace: 'artifacts', kind: 'artifact', id: sib };
  const cases: Array<[string, (c: any) => void, boolean]> = [
    ['M2-1 sibling secondary', (c) => { c.secondary = [{ resource: sibRes, source: SRC }]; }, true],
    ['M2-1 duplicate secondary', (c) => { c.secondary = [{ resource: PAGE, source: SRC }]; }, false],
    ['M2-2a two bindings', (c) => { c.visualAnchors = [c.visualAnchors[0], c.visualAnchors[0]]; }, true],
    ['M2-2b zero bindings', (c) => { c.visualAnchors = []; }, true],
    ['M2-2c text kind', (c) => { c.visualAnchors[0].anchor.kind = 'text'; }, true],
    ['M2-2d frame width 0', (c) => { c.visualAnchors[0].frame.width = 0; }, true],
    ['M2-2e shape overflow', (c) => { c.visualAnchors[0].shape.x = 900000; c.visualAnchors[0].shape.width = 100001; }, true],
    ['M2-2f style present', (c) => { c.visualAnchors[0].style = 'x'; }, true],
    ['M2-3 body marker', (c) => { c.body.text = 'hello'; }, true],
    ['M2-3 provisional specDigest', (c) => { c.body.codec.specDigest = 'plain-spec-digest-v1'; }, true],
    ['M2-4 anchor source', (c) => { c.visualAnchors[0].anchor.source = { ...SRC, sourceVersion: sib }; }, true],
    ['M2-4 anchor renderVersion', (c) => { c.visualAnchors[0].anchor.renderVersion = sib; }, true],
    ['M2-5 sibling binding', (c) => { c.visualAnchors[0].anchor.resource = sibRes; }, true],
  ];
  for (const [label, mut, canonOk] of cases) {
    const c = base() as any; mut(c);
    if (canonOk) assert.ok(canon(c).length > 0, `${label} canonical hashes RED`);
    else assert.throws(() => canon(c), `${label} canonical duplicate-target`);
    assert.throws(() => validateD1Creation('annotation', c, ctx), /invalid-request/, label);
  }
});
test('O1 state (a) injected rule, state (b) structural', () => {
  const o1 = { digestFor: (): string => 'd', shapeId: 'pick' };
  validateD1Creation('annotation', base(), ctx, o1);
  const bad = base() as any; bad.visualAnchors[0].frame.digest = 'other';
  assert.throws(() => validateD1Creation('annotation', bad, ctx, o1), /invalid-request/);
});

import { encodePin, readPin, type ReviewAnchor } from '../core/src/review/anchor.ts';
import { assembleThreads, type CommentsHead } from '../server/comments/assemble.ts';

const selection = (): ReviewAnchor => {
  const points: [number, number][] = [[0, 0], [1, 0], [1, 1], [0, 1]];
  return {
    kind: 'rect', context: { version: releaseId, width: 800, height: 600, theme: 'dark', zoom: 2 },
    elements: [{ id: '', path: '#chapter', role: 'paragraph', text: '<img onerror="x"> &', points, share: 1 }],
    container: { path: '#chapter', points }, image: 'A'.repeat(1792),
  };
};
function annotation(shapeId: string, text = 'pin') {
  const data = base();
  const [binding] = data.visualAnchors as object[];
  return { ...data, visualAnchors:[{...binding,shapeId}], body: { text, codec: { ...BODY_CODEC, extensions: [] } } };
}
test('an optional reader annotation round trips through canonical storage and the old listing', () => {
  const text = encodePin(selection());
  assert.doesNotMatch(text, /[<>&]/);
  validateD1Creation('annotation', annotation(text), ctx);
  assert.ok(canon(annotation(text)));
  const listed = (shape: string, body = 'pin') => assembleThreads([
    { kind: 'annotation-revision', ...annotation(shape,body) },
    { kind: 'thread-structure-revision', annotationId: base().annotationId, threadId: 't' },
    { kind: 'comment-revision', threadId: 't', body: { text: 'Original comment' } },
  ] as unknown as CommentsHead[], ctx)[0];
  assert.deepEqual(listed(text).reviewAnchor, selection());
  assert.deepEqual(listed('pick',text).reviewAnchor, selection());
  assert.throws(() => validateD1Creation('annotation', annotation('pick',text),ctx), /annotation marker/);
  for (const legacy of ['pin', 'pin:1:bad']) {
    assert.equal(listed('pick',legacy).reviewAnchor, undefined);
    assert.equal(listed('pick',legacy).rows[0].text, 'Original comment');
  }
  assert.equal(listed('pin:1:bad').reviewAnchor,undefined);
});

test('reject wrong release, unchecked text, image, element, size and coordinate fields', () => {
  const wrong: ((a: ReviewAnchor) => void)[] = [
    a => { a.context.version = sib; }, a => { a.context.zoom = 0; },
    a => { a.image = 'data:image/svg+xml,<svg/>'; }, a => { a.elements = []; },
    a => { a.elements[0].points[0][1] = Infinity; }, a => { a.container.points.pop(); },
    a => { a.elements[0].share = -1; }, a => { a.elements[0].excluded = true; },
    a => { Object.assign(a.elements[0], { html: '<b>' }); },
    a => { a.elements = Array.from({ length: 12 }, (_, i) => ({ ...a.elements[0], path: '#' + i, text: '界'.repeat(240) })); },
  ];
  for (const change of wrong) {
    const anchor = selection();
    change(anchor);
    const text = encodePin(anchor);
    assert.equal(readPin(text, releaseId), undefined);
    assert.throws(() => validateD1Creation('annotation', annotation(text), ctx), /invalid-request/);
  }
  assert.throws(() => validateD1Creation('annotation', annotation('pin:1:' + JSON.stringify(selection())), ctx), /invalid-request/);
  const resized = selection();
  resized.context.width = 390;
  assert.throws(() => validateD1Creation('annotation', annotation(encodePin(resized)), ctx), /annotation context/);
});

test('the reader escapes markup in JSON without altering stored plain text', async () => {
  const original = { text: '</script><p>R&D</p>' };
  const response = await readerJson(Response.json(original));
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  const wire = await response.text();
  assert.doesNotMatch(wire, /[<>&]/);
  assert.deepEqual(JSON.parse(wire), original);
});
