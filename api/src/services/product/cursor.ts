import { createHmac, timingSafeEqual } from 'node:crypto';

export const CURSOR_MAX_BYTES = 1024 as const;
export const CURSOR_MIN_LIMIT = 1 as const;
export const CURSOR_MAX_LIMIT = 100 as const;
export const CURSOR_DEFAULT_LIMIT = 20 as const;

export interface CursorPageV1 {
  readonly limit: number;
  readonly cursor: string | null;
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
  readonly pinnedGenerationId: string | null;
}

export interface CursorState {
  readonly v: 1;
  readonly domain: string;
  readonly pinnedGenerationId: string | null;
  readonly sortKey: string;
}

export type CursorDecodeResult =
  | { readonly ok: true; readonly state: CursorState }
  | { readonly ok: false; readonly reason: 'invalid_cursor' };

export interface CursorCodec {
  readonly encode: (state: CursorState) => string;
  readonly decode: (domain: string, token: string) => CursorDecodeResult;
}

const SIGNATURE_CHARS = 43;
const checkPin = (pin: string | null) => {
  if (pin !== null && !/^gen:\d{10}$/u.test(pin)) throw new Error('invalid_generation');
  return pin;
};
export class CursorGenerationExpired extends Error {
  constructor() { super('CURSOR_GENERATION_EXPIRED'); }
}
const invalid = { ok: false as const, reason: 'invalid_cursor' as const };

export const assertCursorLimit = (limit: number, max: 50 | 100 = CURSOR_MAX_LIMIT): number => {
  if (!Number.isInteger(limit) || limit < CURSOR_MIN_LIMIT || limit > max) {
    throw new Error(`limit must be ${CURSOR_MIN_LIMIT}..${max}`);
  }
  return limit;
};

export const cursorPage = (page: CursorPageV1): CursorPageV1 => ({
  ...page, limit: assertCursorLimit(page.limit), pinnedGenerationId: checkPin(page.pinnedGenerationId),
});

export const emptyCursorPage = (limit: number = CURSOR_DEFAULT_LIMIT): CursorPageV1 =>
  cursorPage({ limit, cursor: null, nextCursor: null, hasMore: false, pinnedGenerationId: null });

export const createCursorCodec = (secret: string): CursorCodec => {
  if (secret.length < 16) throw new Error('cursor secret must be at least 16 characters');

  const sign = (payload: string): string =>
    createHmac('sha256', secret).update('sentropic.product/v1:cursor:').update(payload).digest().toString('base64url');

  return {
    encode(state) {
      checkPin(state.pinnedGenerationId);
      if (state.domain.length === 0) throw new Error('cursor domain must not be empty');
      const payload = Buffer.from(JSON.stringify(state), 'utf8').toString('base64url');
      const token = `${payload}${sign(payload)}`;
      if (Buffer.byteLength(token, 'utf8') > CURSOR_MAX_BYTES) throw new Error('cursor too long');
      return token;
    },
    decode(domain, token) {
      if (typeof token !== 'string' || token.length <= SIGNATURE_CHARS) return invalid;
      if (Buffer.byteLength(token, 'utf8') > CURSOR_MAX_BYTES) return invalid;
      const payload = token.slice(0, -SIGNATURE_CHARS);
      const signature = token.slice(-SIGNATURE_CHARS);
      const expected = sign(payload);
      const provided = Buffer.from(signature);
      const wanted = Buffer.from(expected);
      if (provided.length !== wanted.length || !timingSafeEqual(provided, wanted)) return invalid;
      let parsed: unknown;
      try {
        parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
      } catch {
        return invalid;
      }
      if (typeof parsed !== 'object' || parsed === null) return invalid;
      const state = parsed as Partial<CursorState>;
      if (state.v !== 1 || state.domain !== domain || typeof state.sortKey !== 'string') {
        return invalid;
      }
      if (state.pinnedGenerationId !== null && typeof state.pinnedGenerationId !== 'string') {
        return invalid;
      }
      return { ok: true, state: { v: 1, domain, sortKey: state.sortKey, pinnedGenerationId: state.pinnedGenerationId } };
    },
  };
};

export interface KeysetPageInput<T> {
  readonly items: readonly T[];
  readonly sortKeyOf: (item: T) => string;
  readonly codec: CursorCodec;
  readonly domain: string;
  readonly pinnedGenerationId: string | null;
  readonly limit?: number;
  readonly maxLimit?: 50 | 100;
  readonly cursor?: string | null;
}

export interface KeysetPageResult<T> {
  readonly items: readonly T[];
  readonly page: CursorPageV1;
}

export const keysetPage = <T>(input: KeysetPageInput<T>): KeysetPageResult<T> => {
  const limit = assertCursorLimit(input.limit ?? CURSOR_DEFAULT_LIMIT, input.maxLimit);
  const ordered = [...input.items].sort((left, right) =>
    input.sortKeyOf(left) < input.sortKeyOf(right) ? -1 : input.sortKeyOf(left) > input.sortKeyOf(right) ? 1 : 0);
  const cursor = input.cursor ?? null;
  let start = 0;
  if (cursor !== null) {
    const decoded = input.codec.decode(input.domain, cursor);
    if (!decoded.ok) throw new Error('invalid_cursor');
    if (decoded.state.pinnedGenerationId !== input.pinnedGenerationId) {
      if (input.pinnedGenerationId === null || decoded.state.pinnedGenerationId === null) throw new Error('invalid_cursor');
      throw new CursorGenerationExpired();
    }
    const after = decoded.state.sortKey;
    start = ordered.findIndex((item) => input.sortKeyOf(item) > after);
    if (start < 0) start = ordered.length;
  }
  const slice = ordered.slice(start, start + limit);
  const hasMore = ordered.length > start + slice.length;
  const nextCursor = hasMore && slice.length > 0
    ? input.codec.encode({ v: 1, domain: input.domain,
      pinnedGenerationId: input.pinnedGenerationId, sortKey: input.sortKeyOf(slice[slice.length - 1]!) })
    : null;
  return {
    items: slice,
    page: cursorPage({ limit, cursor, nextCursor, hasMore, pinnedGenerationId: input.pinnedGenerationId }),
  };
};
