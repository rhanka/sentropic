import { describe, expect, it } from 'vitest';
import {
  CURSOR_MAX_BYTES,
  cursorPage,
  emptyCursorPage,
  createCursorCodec,
  keysetPage,
} from '../../src/services/product/cursor';

describe('CursorPageV1', () => {
  const codec = createCursorCodec('cursor-secret-for-tests');

  it('caps a standard list at 1..100 and defaults to 20', () => {
    expect(keysetPage({ items: Array.from({ length: 25 }, (_, index) => `app-${index}`),
      sortKeyOf: (item) => item, limit: undefined, codec, domain: 'product.apps',
      pinnedGenerationId: null }).page).toMatchObject({ limit: 20, cursor: null,
      hasMore: true, pinnedGenerationId: null });
    expect(() => keysetPage({ items: [], sortKeyOf: (item: string) => item, limit: 101, codec,
      domain: 'product.apps', pinnedGenerationId: null })).toThrowError('limit must be 1..100');
    expect(() => keysetPage({ items: [], sortKeyOf: (item: string) => item, limit: 0, codec,
      domain: 'product.apps', pinnedGenerationId: null })).toThrowError('limit must be 1..100');
  });

  it('pins the snapshot on the page and round-trips an opaque cursor', () => {
    const first = keysetPage({ items: ['a', 'b', 'c'], sortKeyOf: (item) => item, limit: 2, codec,
      domain: 'product.apps', pinnedGenerationId: null });
    expect(first.items).toEqual(['a', 'b']);
    expect(first.page.nextCursor).toMatch(/^[A-Za-z0-9_-]+$/u);
    expect(first.page.nextCursor?.length).toBeLessThanOrEqual(CURSOR_MAX_BYTES);
    const second = keysetPage({ items: ['a', 'b', 'c'], sortKeyOf: (item) => item, limit: 2, codec,
      domain: 'product.apps', pinnedGenerationId: null, cursor: first.page.nextCursor });
    expect(second.items).toEqual(['c']);
    expect(second.page.hasMore).toBe(false);
    expect(second.page.nextCursor).toBeNull();
    expect(second.page.cursor).toBe(first.page.nextCursor);
  });

  it('refuses a tampered, foreign-domain or oversized cursor', () => {
    const token = keysetPage({ items: ['a', 'b'], sortKeyOf: (item) => item, limit: 1, codec,
      domain: 'product.apps', pinnedGenerationId: null }).page.nextCursor!;
    expect(codec.decode('product.apps', `${token}x`)).toEqual({ ok: false, reason: 'invalid_cursor' });
    expect(codec.decode('git.log', token)).toEqual({ ok: false, reason: 'invalid_cursor' });
    expect(codec.decode('product.apps', 'x'.repeat(CURSOR_MAX_BYTES + 1)))
      .toEqual({ ok: false, reason: 'invalid_cursor' });
    expect(codec.decode('product.apps', 'not-a-cursor')).toEqual({ ok: false, reason: 'invalid_cursor' });
    expect(codec.decode('product.apps', token)).toEqual({ ok: true,
      state: { v: 1, domain: 'product.apps', pinnedGenerationId: null, sortKey: 'a' } });
  });

  it('keeps a generation-pinned page distinct from a keyset-only page', () => {
    const pinned = cursorPage({ limit: 20, cursor: null, nextCursor: null, hasMore: false,
      pinnedGenerationId: 'gen:1234567890' });
    expect(pinned.pinnedGenerationId).toBe('gen:1234567890');
    expect(emptyCursorPage(10)).toEqual({ limit: 10, cursor: null, nextCursor: null,
      hasMore: false, pinnedGenerationId: null });
  });
});

it('rejects invalid generation ids, expired pins and excessive search limits', () => {
  const codec = createCursorCodec('cursor-secret-for-tests');
  const input = { items: ['a', 'b'], sortKeyOf: (item: string) => item, codec, domain: 'git.log',
    limit: 1, pinnedGenerationId: 'gen:1234567890' };
  const cursor = keysetPage(input).page.nextCursor;
  expect(() => keysetPage({ ...input, cursor, pinnedGenerationId: 'gen:1234567891' }))
    .toThrow('CURSOR_GENERATION_EXPIRED');
  expect(() => keysetPage({ ...input, pinnedGenerationId: 'gen:7' })).toThrow('invalid_generation');
  expect(() => keysetPage({ ...input, limit: 51, maxLimit: 50 })).toThrow('limit must be 1..50');
});
