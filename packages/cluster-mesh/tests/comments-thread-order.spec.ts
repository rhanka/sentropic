import { describe, expect, it } from 'vitest';
import { createCommentRevision, createThreadStructureRevision } from '@sentropic/comments';
import { pgEnabled } from './storage/pg-driver.js';
import { commentsHost } from './storage/comments-host.js';
import { chainIdentity, commentsObjectKey } from '../src/comments/storage-schema.js';
import { emptyEffects } from '../src/storage/staged-preparation.js';
import { conformanceBody, conformanceCapacity, conformanceResource, conformanceTarget } from '../assets/storage/comments/oracle/conformance.mjs';
describe.skipIf(!pgEnabled)('comments thread order (chronological listing)', () => {
  const prov = (principal: string, registeredAt: number) => ({ registration: { principal, registeredAt }, attribution: { variant: 'human' as const, assertionClass: 'self-declared' as const, evidence: 'user-account' } });
  it('lists chronologically, not chain-key order, and tie breaks by commentId', async () => {
    const h = await commentsHost();
    try {
      const resource = conformanceResource(h.scope, 'page-a');
      const thread = createThreadStructureRevision(null, { scope: h.scope, threadId: 't1', trigger: 'initial-registration', primary: conformanceTarget(resource), annotationId: null, provenance: prov('author-1', 1717000000000) }, conformanceCapacity());
      await h.module.withContext(h.grant, async () => {
        await h.module.store.appendThreadStructureRevision(h.scope, 't1', thread, { kind: 'creation', aggregateVersion: 0 });
        const ids = ['R0','R1','R2','R3','R4'] as const;
        const times: Record<string, number> = { R0: 1000, R1: 2000, R2: 3000, R3: 4000, R4: 5000 };
        const raws: Record<string, any> = {};
        for (const id of ids) raws[id] = createCommentRevision(null, { scope: h.scope, threadId: 't1', commentId: id, parentCommentId: null, structureRevision: { id: 't1', hash: thread.hash }, annotationPin: null, body: conformanceBody(`body-${id}`), provenance: prov('author-1', times[id]) }, conformanceCapacity());
        // prove hash order is not chronological for this set (direct string compare)
        const keys = ids.map(id=>[id, chainIdentity({kind:'comment-revisions', commentId:id}).key] as const).sort((x,y)=> x[1] < y[1] ? -1 : 1).map(([id])=>id);
        expect(keys).not.toEqual([...ids]); // observed R0,R1,R4,R3,R2-like scramble
        for (const id of ids) await h.module.store.appendCommentRevision(h.scope, id, raws[id], { kind: 'creation', aggregateVersion: 0 });
      });
      const page = await h.module.withContext(h.grant, () => h.module.services.listThreadComments({ scope: h.scope, threadId: 't1', page: { limit: 100 } }));
      expect(page).not.toBeNull();
      const commentIds = (page!.records as any[]).map(r=>r.commentId);
      expect(commentIds).toEqual(['R0','R1','R2','R3','R4']);
      // tie case: same createdAt, different commentId
      const h2 = await commentsHost();
      try {
        const resource2 = conformanceResource(h2.scope, 'page-a');
        const thread2 = createThreadStructureRevision(null, { scope: h2.scope, threadId: 't1', trigger: 'initial-registration', primary: conformanceTarget(resource2), annotationId: null, provenance: prov('author-1', 1717000000000) }, conformanceCapacity());
        await h2.module.withContext(h2.grant, async () => {
          await h2.module.store.appendThreadStructureRevision(h2.scope, 't1', thread2, { kind: 'creation', aggregateVersion: 0 });
          await h2.module.store.appendCommentRevision(h2.scope, 'b', createCommentRevision(null, { scope: h2.scope, threadId: 't1', commentId: 'b', parentCommentId: null, structureRevision: { id: 't1', hash: thread2.hash }, annotationPin: null, body: conformanceBody('b'), provenance: prov('author-1', 2000) }, conformanceCapacity()), { kind: 'creation', aggregateVersion: 0 });
          await h2.module.store.appendCommentRevision(h2.scope, 'a', createCommentRevision(null, { scope: h2.scope, threadId: 't1', commentId: 'a', parentCommentId: null, structureRevision: { id: 't1', hash: thread2.hash }, annotationPin: null, body: conformanceBody('a'), provenance: prov('author-1', 2000) }, conformanceCapacity()), { kind: 'creation', aggregateVersion: 0 });
        });
        const p2 = await h2.module.withContext(h2.grant, () => h2.module.services.listThreadComments({ scope: h2.scope, threadId: 't1', page: { limit: 100 } }));
        expect((p2!.records as any[]).map(r=>r.commentId)).toEqual(['a','b']);
      } finally { await h2.fixture.close(); }
    } finally { await h.fixture.close(); }
  });
  it('pagination keeps chronological order', async () => {
    const h = await commentsHost();
    try {
      const resource = conformanceResource(h.scope, 'page-a');
      const thread = createThreadStructureRevision(null, { scope: h.scope, threadId: 't1', trigger: 'initial-registration', primary: conformanceTarget(resource), annotationId: null, provenance: prov('author-1', 1717000000000) }, conformanceCapacity());
      await h.module.withContext(h.grant, async () => {
        await h.module.store.appendThreadStructureRevision(h.scope, 't1', thread, { kind: 'creation', aggregateVersion: 0 });
        for (let i=0;i<5;i++) {
          const id = `c${i}`;
          await h.module.store.appendCommentRevision(h.scope, id, createCommentRevision(null, { scope: h.scope, threadId: 't1', commentId: id, parentCommentId: null, structureRevision: { id: 't1', hash: thread.hash }, annotationPin: null, body: conformanceBody(id), provenance: prov('author-1', 1000+i*1000) }, conformanceCapacity()), { kind: 'creation', aggregateVersion: 0 });
        }
      });
      const all: string[] = [];
      let cursor: string | null = null;
      let pages = 0;
      while (true) {
        const pg = await h.module.withContext(h.grant, () => h.module.services.listThreadComments({ scope: h.scope, threadId: 't1', page: { limit: 2, cursor } }));
        all.push(...(pg!.records as any[]).map(r=>r.commentId));
        cursor = pg!.nextCursor;
        pages++;
        if (!cursor) break;
        expect(pages).toBeLessThan(10);
      }
      expect(all).toEqual(['c0','c1','c2','c3','c4']);
      expect(pages).toBe(3);
    } finally { await h.fixture.close(); }
  });
  it('refuses old chain-key cursor', async () => {
    const h = await commentsHost();
    try {
      const resource = conformanceResource(h.scope, 'page-a');
      const thread = createThreadStructureRevision(null, { scope: h.scope, threadId: 't1', trigger: 'initial-registration', primary: conformanceTarget(resource), annotationId: null, provenance: prov('author-1', 1717000000000) }, conformanceCapacity());
      await h.module.withContext(h.grant, async () => {
        await h.module.store.appendThreadStructureRevision(h.scope, 't1', thread, { kind: 'creation', aggregateVersion: 0 });
        await h.module.store.appendCommentRevision(h.scope, 'c1', createCommentRevision(null, { scope: h.scope, threadId: 't1', commentId: 'c1', parentCommentId: null, structureRevision: { id: 't1', hash: thread.hash }, annotationPin: null, body: conformanceBody('x'), provenance: prov('author-1', 1000) }, conformanceCapacity()), { kind: 'creation', aggregateVersion: 0 });
      });
      const old = chainIdentity({ kind: 'comment-revisions', commentId: 'c1' }).key;
      const attempt = () => h.module.withContext(h.grant, () => h.module.services.listThreadComments({ scope: h.scope, threadId: 't1', page: { limit: 10, cursor: old } }));
      await expect(attempt()).rejects.toMatchObject({ code: 'invalid-command', message: expect.stringContaining('invalid comments query continuation') });
    } finally { await h.fixture.close(); }
  });
  it('author/createdAt/editedAt values', async () => {
    const h = await commentsHost();
    try {
      const resource = conformanceResource(h.scope, 'page-a');
      const thread = createThreadStructureRevision(null, { scope: h.scope, threadId: 't1', trigger: 'initial-registration', primary: conformanceTarget(resource), annotationId: null, provenance: prov('author-1', 1717000000000) }, conformanceCapacity());
      await h.module.withContext(h.grant, async () => {
        await h.module.store.appendThreadStructureRevision(h.scope, 't1', thread, { kind: 'creation', aggregateVersion: 0 });
        const first = createCommentRevision(null, { scope: h.scope, threadId: 't1', commentId: 'c1', parentCommentId: null, structureRevision: { id: 't1', hash: thread.hash }, annotationPin: null, body: conformanceBody('one'), provenance: prov('alice', 1000) }, conformanceCapacity());
        await h.module.store.appendCommentRevision(h.scope, 'c1', first, { kind: 'creation', aggregateVersion: 0 });
        const secondRev = createCommentRevision(first, { scope: h.scope, threadId: 't1', commentId: 'c1', parentCommentId: null, structureRevision: { id: 't1', hash: thread.hash }, annotationPin: null, body: conformanceBody('one edited'), provenance: prov('alice', 2000) }, conformanceCapacity());
        await h.module.store.appendCommentRevision(h.scope, 'c1', secondRev, { kind: 'revision', revisionHash: first.hash });
        await h.module.store.appendCommentRevision(h.scope, 'c2', createCommentRevision(null, { scope: h.scope, threadId: 't1', commentId: 'c2', parentCommentId: null, structureRevision: { id: 't1', hash: thread.hash }, annotationPin: null, body: conformanceBody('two'), provenance: prov('bob', 1500) }, conformanceCapacity()), { kind: 'creation', aggregateVersion: 0 });
      });
      const page = await h.module.withContext(h.grant, () => h.module.services.listThreadComments({ scope: h.scope, threadId: 't1', page: { limit: 100 } }));
      const byId = new Map((page!.records as any[]).map((r,i)=>[r.commentId, { state: page!.states[i], record: r }]));
      const c1 = byId.get('c1')!;
      expect(c1.state.author).toBe('alice');
      expect(c1.state.createdAt).toBe(1000);
      expect(c1.state.editedAt).toBe(2000);
      const c2 = byId.get('c2')!;
      expect(c2.state.author).toBe('bob');
      expect(c2.state.createdAt).toBe(1500);
      expect(c2.state.editedAt).toBeNull();
      // chronological order still: c1 (1000) before c2 (1500) even though c1 edited later
      expect((page!.records as any[]).map(r=>r.commentId)).toEqual(['c1','c2']);
    } finally { await h.fixture.close(); }
  });
  it('other listings unchanged (by-resource, retained headers)', async () => {
    const h = await commentsHost();
    try {
      const resource = conformanceResource(h.scope, 'page-a');
      const thread = createThreadStructureRevision(null, { scope: h.scope, threadId: 't1', trigger: 'initial-registration', primary: conformanceTarget(resource), annotationId: null, provenance: prov('author-1', 1717000000000) }, conformanceCapacity());
      await h.module.withContext(h.grant, async () => {
        await h.module.store.appendThreadStructureRevision(h.scope, 't1', thread, { kind: 'creation', aggregateVersion: 0 });
        await h.module.store.appendCommentRevision(h.scope, 'c1', createCommentRevision(null, { scope: h.scope, threadId: 't1', commentId: 'c1', parentCommentId: null, structureRevision: { id: 't1', hash: thread.hash }, annotationPin: null, body: conformanceBody('x'), provenance: prov('author-1', 1000) }, conformanceCapacity()), { kind: 'creation', aggregateVersion: 0 });
      });
      const byRes = await h.module.withContext(h.grant, () => h.module.services.listByResource({ scope: h.scope, resource }));
      expect(byRes.records.length).toBeGreaterThanOrEqual(1);
      expect((byRes.states as any[]).every((s:any)=> s.author === undefined && s.createdAt === undefined)).toBe(true);
      const headers = await h.bound.query('retained-headers', { selection: { kind: 'comment-revisions', commentId: 'c1' } }, { limit: 10, cursor: null });
      expect((headers.records as any[]).length).toBeGreaterThanOrEqual(1);
      expect((headers.records as any[])[0]).toMatchObject({ selection: { kind: 'comment-revisions', commentId: 'c1' } });
    } finally { await h.fixture.close(); }
  });
  it('resolves equal createdAt by commentId across a page boundary', async () => {
    const h = await commentsHost();
    try {
      const resource = conformanceResource(h.scope, 'page-a');
      const thread = createThreadStructureRevision(null, { scope: h.scope, threadId: 't1', trigger: 'initial-registration', primary: conformanceTarget(resource), annotationId: null, provenance: prov('author-1', 1717000000000) }, conformanceCapacity());
      await h.module.withContext(h.grant, async () => {
        await h.module.store.appendThreadStructureRevision(h.scope, 't1', thread, { kind: 'creation', aggregateVersion: 0 });
        for (const id of ['d', 'b', 'a', 'c']) {
          await h.module.store.appendCommentRevision(h.scope, id, createCommentRevision(null, { scope: h.scope, threadId: 't1', commentId: id, parentCommentId: null, structureRevision: { id: 't1', hash: thread.hash }, annotationPin: null, body: conformanceBody(id), provenance: prov('author-1', 2000) }, conformanceCapacity()), { kind: 'creation', aggregateVersion: 0 });
        }
      });
      const single = await h.module.withContext(h.grant, () => h.module.services.listThreadComments({ scope: h.scope, threadId: 't1', page: { limit: 100 } }));
      const expected = (single!.records as any[]).map((r) => r.commentId);
      expect(expected).toEqual(['a', 'b', 'c', 'd']);
      for (const limit of [2, 1] as const) {
        const all: string[] = [];
        let cursor: string | null = null;
        let pages = 0;
        while (true) {
          const pg = await h.module.withContext(h.grant, () => h.module.services.listThreadComments({ scope: h.scope, threadId: 't1', page: { limit, cursor } }));
          all.push(...(pg!.records as any[]).map((r) => r.commentId));
          cursor = pg!.nextCursor;
          pages++;
          if (!cursor) break;
          expect(pages).toBeLessThan(10);
        }
        expect(all).toEqual(expected);
        expect(new Set(all).size).toBe(all.length);
        expect(pages).toBe(Math.ceil(expected.length / limit));
      }
      const atTwo: string[] = [];
      let cur: string | null = null;
      while (true) {
        const pg = await h.module.withContext(h.grant, () => h.module.services.listThreadComments({ scope: h.scope, threadId: 't1', page: { limit: 2, cursor: cur } }));
        atTwo.push(...(pg!.records as any[]).map((r) => r.commentId));
        cur = pg!.nextCursor;
        if (!cur) break;
      }
      expect(atTwo).toEqual(['a', 'b', 'c', 'd']);
    } finally { await h.fixture.close(); }
  });
  it('skips erased genesis payload without throwing and limit-1 paging reaches later comments', async () => {
    const h = await commentsHost();
    try {
      const resource = conformanceResource(h.scope, 'page-a');
      const thread = createThreadStructureRevision(null, { scope: h.scope, threadId: 't1', trigger: 'initial-registration', primary: conformanceTarget(resource), annotationId: null, provenance: prov('author-1', 1717000000000) }, conformanceCapacity());
      await h.module.withContext(h.grant, async () => {
        await h.module.store.appendThreadStructureRevision(h.scope, 't1', thread, { kind: 'creation', aggregateVersion: 0 });
        await h.module.store.appendCommentRevision(h.scope, 'c1', createCommentRevision(null, { scope: h.scope, threadId: 't1', commentId: 'c1', parentCommentId: null, structureRevision: { id: 't1', hash: thread.hash }, annotationPin: null, body: conformanceBody('c1'), provenance: prov('author-1', 1000) }, conformanceCapacity()), { kind: 'creation', aggregateVersion: 0 });
        const genesis = createCommentRevision(null, { scope: h.scope, threadId: 't1', commentId: 'c2', parentCommentId: null, structureRevision: { id: 't1', hash: thread.hash }, annotationPin: null, body: conformanceBody('c2'), provenance: prov('author-1', 2000) }, conformanceCapacity());
        await h.module.store.appendCommentRevision(h.scope, 'c2', genesis, { kind: 'creation', aggregateVersion: 0 });
        const head = createCommentRevision(genesis, { scope: h.scope, threadId: 't1', commentId: 'c2', parentCommentId: null, structureRevision: { id: 't1', hash: thread.hash }, annotationPin: null, body: conformanceBody('c2 edited'), provenance: prov('author-1', 2500) }, conformanceCapacity());
        await h.module.store.appendCommentRevision(h.scope, 'c2', head, { kind: 'revision', revisionHash: genesis.hash });
        await h.module.store.appendCommentRevision(h.scope, 'c3', createCommentRevision(null, { scope: h.scope, threadId: 't1', commentId: 'c3', parentCommentId: null, structureRevision: { id: 't1', hash: thread.hash }, annotationPin: null, body: conformanceBody('c3'), provenance: prov('author-1', 3000) }, conformanceCapacity()), { kind: 'creation', aggregateVersion: 0 });
        await h.fixture.tx.run(false, (session) => session.execute({ text: `UPDATE "${h.fixture.name}".payloads SET bytes=NULL, erased=true WHERE target=$1 AND hash=$2`, values: [chainIdentity({ kind: 'comment-revisions', commentId: 'c2' }).key, genesis.hash] }));
      });
      const page = await h.module.withContext(h.grant, () => h.module.services.listThreadComments({ scope: h.scope, threadId: 't1', page: { limit: 100 } }));
      expect((page!.records as any[]).map((r) => r.commentId)).toEqual(['c1', 'c3']);
      const all: string[] = [];
      let cursor: string | null = null;
      let pages = 0;
      while (true) {
        const pg = await h.module.withContext(h.grant, () => h.module.services.listThreadComments({ scope: h.scope, threadId: 't1', page: { limit: 1, cursor } }));
        all.push(...(pg!.records as any[]).map((r) => r.commentId));
        cursor = pg!.nextCursor;
        pages++;
        if (!cursor) break;
        expect(pages).toBeLessThan(10);
      }
      expect(all).toEqual(['c1', 'c3']);
      expect(new Set(all).size).toBe(all.length);
      expect(pages).toBe(3);
    } finally { await h.fixture.close(); }
  });
  it('skips erased head payload without throwing and limit-1 paging reaches later comments', async () => {
    const h = await commentsHost();
    try {
      const resource = conformanceResource(h.scope, 'page-a');
      const thread = createThreadStructureRevision(null, { scope: h.scope, threadId: 't1', trigger: 'initial-registration', primary: conformanceTarget(resource), annotationId: null, provenance: prov('author-1', 1717000000000) }, conformanceCapacity());
      let headHash = '';
      await h.module.withContext(h.grant, async () => {
        await h.module.store.appendThreadStructureRevision(h.scope, 't1', thread, { kind: 'creation', aggregateVersion: 0 });
        await h.module.store.appendCommentRevision(h.scope, 'c1', createCommentRevision(null, { scope: h.scope, threadId: 't1', commentId: 'c1', parentCommentId: null, structureRevision: { id: 't1', hash: thread.hash }, annotationPin: null, body: conformanceBody('c1'), provenance: prov('author-1', 1000) }, conformanceCapacity()), { kind: 'creation', aggregateVersion: 0 });
        const genesis = createCommentRevision(null, { scope: h.scope, threadId: 't1', commentId: 'c2', parentCommentId: null, structureRevision: { id: 't1', hash: thread.hash }, annotationPin: null, body: conformanceBody('c2'), provenance: prov('author-1', 2000) }, conformanceCapacity());
        await h.module.store.appendCommentRevision(h.scope, 'c2', genesis, { kind: 'creation', aggregateVersion: 0 });
        const head = createCommentRevision(genesis, { scope: h.scope, threadId: 't1', commentId: 'c2', parentCommentId: null, structureRevision: { id: 't1', hash: thread.hash }, annotationPin: null, body: conformanceBody('c2 edited'), provenance: prov('author-1', 2500) }, conformanceCapacity());
        await h.module.store.appendCommentRevision(h.scope, 'c2', head, { kind: 'revision', revisionHash: genesis.hash });
        headHash = head.hash;
        await h.module.store.appendCommentRevision(h.scope, 'c3', createCommentRevision(null, { scope: h.scope, threadId: 't1', commentId: 'c3', parentCommentId: null, structureRevision: { id: 't1', hash: thread.hash }, annotationPin: null, body: conformanceBody('c3'), provenance: prov('author-1', 3000) }, conformanceCapacity()), { kind: 'creation', aggregateVersion: 0 });
        await h.fixture.tx.run(false, (session) => session.execute({ text: `UPDATE "${h.fixture.name}".payloads SET bytes=NULL, erased=true WHERE target=$1 AND hash=$2`, values: [chainIdentity({ kind: 'comment-revisions', commentId: 'c2' }).key, headHash] }));
      });
      const page = await h.module.withContext(h.grant, () => h.module.services.listThreadComments({ scope: h.scope, threadId: 't1', page: { limit: 100 } }));
      expect((page!.records as any[]).map((r) => r.commentId)).toEqual(['c1', 'c3']);
      const all: string[] = [];
      let cursor: string | null = null;
      let pages = 0;
      while (true) {
        const pg = await h.module.withContext(h.grant, () => h.module.services.listThreadComments({ scope: h.scope, threadId: 't1', page: { limit: 1, cursor } }));
        all.push(...(pg!.records as any[]).map((r) => r.commentId));
        cursor = pg!.nextCursor;
        pages++;
        if (!cursor) break;
        expect(pages).toBeLessThan(10);
      }
      expect(all).toEqual(['c1', 'c3']);
      expect(new Set(all).size).toBe(all.length);
      expect(pages).toBe(3);
    } finally { await h.fixture.close(); }
  });
  it('skips barrier-covered middle comment at small limit without losing later comments', async () => {
    const h = await commentsHost();
    try {
      const resource = conformanceResource(h.scope, 'page-a');
      const thread = createThreadStructureRevision(null, { scope: h.scope, threadId: 't1', trigger: 'initial-registration', primary: conformanceTarget(resource), annotationId: null, provenance: prov('author-1', 1717000000000) }, conformanceCapacity());
      await h.module.withContext(h.grant, async () => {
        await h.module.store.appendThreadStructureRevision(h.scope, 't1', thread, { kind: 'creation', aggregateVersion: 0 });
        for (const [id, t] of [['c0', 1000], ['c1', 2000], ['c2', 3000]] as const) {
          await h.module.store.appendCommentRevision(h.scope, id, createCommentRevision(null, { scope: h.scope, threadId: 't1', commentId: id, parentCommentId: null, structureRevision: { id: 't1', hash: thread.hash }, annotationPin: null, body: conformanceBody(id), provenance: prov('author-1', t) }, conformanceCapacity()), { kind: 'creation', aggregateVersion: 0 });
        }
        await h.bound.commitAtomic({ ...emptyEffects(), barriers: [{ boundary: commentsObjectKey('comment', 'c1'), reason: 'authorized-tombstone' }] });
      });
      const page = await h.module.withContext(h.grant, () => h.module.services.listThreadComments({ scope: h.scope, threadId: 't1', page: { limit: 100 } }));
      expect((page!.records as any[]).map((r) => r.commentId)).toEqual(['c0', 'c2']);
      const all: string[] = [];
      let cursor: string | null = null;
      let pages = 0;
      while (true) {
        const pg = await h.module.withContext(h.grant, () => h.module.services.listThreadComments({ scope: h.scope, threadId: 't1', page: { limit: 1, cursor } }));
        all.push(...(pg!.records as any[]).map((r) => r.commentId));
        cursor = pg!.nextCursor;
        pages++;
        if (!cursor) break;
        expect(pages).toBeLessThan(10);
      }
      expect(all).toEqual(['c0', 'c2']);
      expect(new Set(all).size).toBe(all.length);
      expect(pages).toBe(3);
    } finally { await h.fixture.close(); }
  });
});
