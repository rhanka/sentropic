import { decideSessionDisclosure } from '@sentropic/engram/session-front-contracts';
import { describe, expect, it } from 'vitest';
import { authorizeContent, defaultProviderOf, readerFactsFor, type ContentAuthorizationV1 } from '../../src/memory-host/content-authorization.js';

const CLOSED = { readerIsLocal: false, readerContentAuthorized: false };
const record = authorizeContent('demo-1', [{ cli: 'codex', provider: 'openai', acceptedAt: '2026-12-22T14:00:00.000Z' },
  { cli: 'claude', provider: 'anthropic', acceptedAt: '2026-12-22T14:00:00.000Z' }]);

describe('authorization to show text to another provider', () => {
  it('should be closed without a record, for another workspace and for a CLI it does not name', () => {
    expect(readerFactsFor(undefined, 'demo-1', 'claude')).toEqual(CLOSED);
    expect(readerFactsFor(record, 'demo-2', 'claude')).toEqual(CLOSED);
    expect(readerFactsFor(record, 'demo-1', 'agy')).toEqual(CLOSED);
  });

  it('should close again when the record is altered or damaged', () => {
    const readers = [...record.readers, { cli: 'agy', provider: 'google', acceptedAt: '2026-12-22T14:00:00.000Z' }];
    for (const altered of [{ ...record, readers }, { ...record, digest: undefined }, { ...record, readers: null }, { ...record, schemaVersion: 'v2' }]) {
      expect(readerFactsFor(altered as unknown as ContentAuthorizationV1, 'demo-1', 'claude')).toEqual(CLOSED);
    }
  });

  it('should name the declared provider and say that the model is undeclared', () => {
    expect(readerFactsFor(record, 'demo-1', 'claude')).toEqual({ readerModelRef: 'anthropic:undeclared', readerIsLocal: false,
      readerContentAuthorized: true, contentPolicyDigest: record.digest });
    expect(defaultProviderOf('opencode')).toBeUndefined();
    expect(defaultProviderOf('constructor')).toBeUndefined();
  });

  it('should be what the disclosure rule of engram reads: text when authorised, reference otherwise', () => {
    const decide = (cli: string) => {
      const facts = readerFactsFor(record, 'demo-1', cli);
      const me = `sess_pseudo:${'a'.repeat(64)}`;
      return decideSessionDisclosure({ transport: 'journal_ingest', currentSessionPseudoId: me, sourceSessionPseudoId: `sess_pseudo:${'b'.repeat(64)}`,
        binding: { tenant_id: 't', workspace_id: 'demo-1', derived_worktree_id: `wt:${'c'.repeat(64)}`, session_pseudo_id: me, reader_is_local: facts.readerIsLocal,
          reader_content_authorized: facts.readerContentAuthorized, ...(facts.readerModelRef === undefined ? {} : { reader_model_ref: facts.readerModelRef }) } } as never);
    };
    expect(decide('codex')).toMatchObject({ ok: true, value: { disclosure: 'text', readerClass: 'external_authorized' } });
    expect(decide('agy')).toMatchObject({ ok: true, value: { disclosure: 'reference', readerClass: 'external_unauthorized' } });
  });
});
