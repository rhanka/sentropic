import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAnnotationRevision } from '../server/comments/node_modules/@sentropic/comments/dist/index.js';
import { COMMENTS_CAPACITY } from '../server/comments/comments.ts';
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
