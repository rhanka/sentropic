import { describe, expect, it } from 'vitest';
import { createAnnotationRevision, createCommentRevision, createThreadStructureRevision } from '@sentropic/comments';
import * as comments from '../src/comments/index.js';
import { createClusterMeshModules } from '../src/modules/registry.js';
import { createClusterMeshPlugin } from '../src/hono/plugin.js';
import { createClusterMeshRuntime } from '../src/runtime/generation.js';
import { createCanonicalCommentsNamespaceModule } from '../src/compose/comments.js';
import { emptyEffects } from '../src/storage/staged-preparation.js';
import { commentsObjectKey } from '../src/comments/storage-schema.js';
import { pgEnabled } from './storage/pg-driver.js';
import { commentsHost } from './storage/comments-host.js';
import { conformanceBody, conformanceCapacity, conformanceProvenance, conformanceResource, conformanceTarget } from '../assets/storage/comments/oracle/conformance.mjs';
describe.skipIf(!pgEnabled)('comments listings installed-host qualification', () => {
  it('serves both listings through the namespace composition', async () => {
    const h = await commentsHost();
    try {
      const targetA = conformanceResource(h.scope, 'page-a');
      const annotation = createAnnotationRevision(null, { scope: h.scope, annotationId: 'ann-a', primary: conformanceTarget(targetA), secondary: [], visualAnchors: [], body: conformanceBody('pin'), provenance: conformanceProvenance() }, conformanceCapacity());
      const thread = createThreadStructureRevision(null, { scope: h.scope, threadId: 't1', trigger: 'initial-registration', primary: conformanceTarget(targetA), annotationId: null, provenance: conformanceProvenance() }, conformanceCapacity());
      await h.module.withContext(h.grant, async () => {
        await h.module.store.appendAnnotationRevision(h.scope, 'ann-a', annotation, { kind: 'creation', aggregateVersion: 0 });
        await h.module.store.appendThreadStructureRevision(h.scope, 't1', thread, { kind: 'creation', aggregateVersion: 0 });
        await h.module.store.appendCommentRevision(h.scope, 'c1', createCommentRevision(null, { scope: h.scope, threadId: 't1', commentId: 'c1', parentCommentId: null, structureRevision: { id: 't1', hash: thread.hash }, annotationPin: null, body: conformanceBody('reply'), provenance: conformanceProvenance() }, conformanceCapacity()), { kind: 'creation', aggregateVersion: 0 });
      });
      const modules = { ...createClusterMeshModules(), load: async () => comments };
      const ports = { store: h.module.store, capabilities: { check: async () => true }, resolver: { resolve: async () => 'exact' as const }, decisions: { resolve: async () => null } };
      const namespace = await createCanonicalCommentsNamespaceModule(modules, { enabled: true, generationId: 'generation', module: h.module, ports, router: { capacity: h.capacity }, resolveGrant: async (invocation) => {
        const grant = { ...h.grant, token: `namespace:${invocation.invocationId}`, lifetime: { kind: 'invocation' as const, invocationId: invocation.invocationId } };
        await h.root.bindNew(grant); return grant;
      } });
      const runtime = createClusterMeshRuntime({ generationId: 'generation', config: { capacity: { poolSize: 1 } }, receipts: { append: async () => {} }, registration: { authorize: async () => ({ ok: false as const, reason: 'missing_registration' as const }) }, context: { verify: async (input) => ({ invocationId: input.invocationId, correlationId: input.correlationId, generationId: 'generation', principal: { principalId: h.grant.principalId, kind: 'human' as const, verifierId: 'host' }, workspace: { bindingId: 'binding', workspaceId: h.scope.workspaceId, revision: '1' }, scopes: ['/comments'], policyRevision: '1', issuedAt: '2026-10-17T00:00:00Z' }) } });
      const app = createClusterMeshPlugin({ runtime, namespaces: [namespace] });
      const listed = await (await app.request('/comments/threads/by-resource?namespace=conformance&kind=document&id=page-a')).json();
      expect(listed.records).toHaveLength(2);
      expect(listed.records.map((record: { kind: string }) => record.kind).sort()).toEqual(['annotation-revision', 'thread-structure-revision']);
      expect((await (await app.request('/comments/threads/t1/comments')).json()).records).toHaveLength(1);
    } finally {
      await h.fixture.close();
    }
  });
  it('skips chains the reader cannot reach', async () => {
    const h = await commentsHost();
    try {
      const target = conformanceResource(h.scope, 'page-a');
      await h.module.withContext(h.grant, async () => {
        const thread = createThreadStructureRevision(null, { scope: h.scope, threadId: 't1', trigger: 'initial-registration', primary: conformanceTarget(target), annotationId: null, provenance: conformanceProvenance() }, conformanceCapacity());
        await h.module.store.appendThreadStructureRevision(h.scope, 't1', thread, { kind: 'creation', aggregateVersion: 0 });
        await h.module.store.appendCommentRevision(h.scope, 'c1', createCommentRevision(null, { scope: h.scope, threadId: 't1', commentId: 'c1', parentCommentId: null, structureRevision: { id: 't1', hash: thread.hash }, annotationPin: null, body: conformanceBody('reply'), provenance: conformanceProvenance() }, conformanceCapacity()), { kind: 'creation', aggregateVersion: 0 });
        await h.bound.commitAtomic({ ...emptyEffects(), barriers: [{ boundary: commentsObjectKey('thread', 't1'), reason: 'authorized-tombstone' }] });
      });
      const listed = await h.module.withContext(h.grant, () => h.module.services.listByResource({ scope: h.scope, resource: target }));
      expect(listed.records).toHaveLength(0);
      const threadListed = await h.module.withContext(h.grant, () => h.module.services.listThreadComments({ scope: h.scope, threadId: 't1' }));
      expect(threadListed?.records).toHaveLength(0);
    } finally {
      await h.fixture.close();
    }
  });
});
