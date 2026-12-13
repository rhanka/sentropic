/**
 * M4 — bounded JSON structure walk over `stream-json` tokens (design r2 §4.6).
 *
 * The walker owns the token plumbing and nothing else: it reads one complete
 * JSON value as it arrives, assembles every ordinary value under explicit
 * bounds, refuses an ambiguous duplicate field, and hands declared fields to a
 * caller-supplied streamer so their string values are consumed chunk by chunk
 * instead of being assembled.
 *
 * A streamed field only counts once it has been read to its end token. A
 * streamer that returns early would leave the document unvalidated, so that is
 * an error here rather than a silently partial result.
 *
 * The design's tokenizer configuration is fixed: nothing is packed, everything
 * streams, and exactly one document is accepted per request.
 */

import { Readable } from 'node:stream';
import parserStream from 'stream-json';

export type WalkLimits = {
  maxDepth: number;
  maxKeyChars: number;
  maxMetadataChars: number;
  /**
   * Aggregate tokens the walker may consume for one document. Structural
   * complexity is bounded on its own: a document of many empty containers
   * costs almost no metadata characters but still occupies memory.
   */
  maxTokens: number;
  /** Longest single numeric token, in characters — content arrays included. */
  maxNumberChars: number;
  /** Items in one array, or fields in one object. */
  maxArrayItems: number;
  /** Streamed fields one document may declare. */
  maxStagedFields: number;
};

export const WALK_LIMITS: WalkLimits = {
  maxDepth: 8, maxKeyChars: 128, maxMetadataChars: 64 * 1024,
  maxTokens: 100_000, maxNumberChars: 32, maxArrayItems: 10_000, maxStagedFields: 64,
};

/** Consumes one field's string chunks; the walker waits for it per field. */
export type FieldStream<T> = (chunks: AsyncIterable<string>) => Promise<T>;

/** Consumes one byte-array field's numbers; resolves to the staged result. */
export type NumberFieldStream<T> = (chunks: AsyncIterable<number>) => Promise<T>;

/**
 * Brand carried by every placeholder marker (see `placeholders` below).
 * A module-local symbol cannot be produced by caller JSON, so a marker the
 * seam accepts was necessarily minted by this walker for this request.
 */
export const STAGED_MARKER = Symbol('pages.staged-marker');

export type WalkResult<T> = {
  /** The document with streamed fields removed. */
  document: unknown;
  /** What each streamed field resolved to, in document order. */
  streamed: T[];
};

/** The design's tokenizer options: nothing is packed, every value streams. */
const PARSER_OPTIONS = {
  packStrings: false,
  packKeys: false,
  packNumbers: false,
  streamStrings: true,
  streamKeys: true,
  streamNumbers: true,
  jsonStreaming: false,
} as const;

type Token = { name: string; value?: unknown };

const LITERALS: Record<string, unknown> = { trueValue: true, falseValue: false, nullValue: null };

/**
 * Claims one staged placeholder index under its field-count bound and rejects
 * duplicate issuance, ensuring every staged reference has at most one owner.
 */
export function claimStagedIndex(issued: Set<number>, index: number, maxStagedFields: number): number {
  if (index >= maxStagedFields) {
    throw new Error(`JSON request exceeds its ${maxStagedFields}-staged field bound`);
  }
  if (issued.has(index)) {
    throw new Error(`duplicate staged index ${index} in the JSON request`);
  }
  issued.add(index);
  return index;
}

/** Walks one JSON request, streaming declared fields through `field`. */
export async function walkJson<T>(input: {
  bytes: AsyncIterable<Uint8Array>;
  field?: (key: string) => FieldStream<T> | undefined;
  /**
   * M4 wiring — declared array-of-bytes fields (the artifacts profile's
   * `bytes` file content): numbers stream one by one to the hook instead of
   * being assembled, so a large integer array never materializes either.
   */
  arrayField?: (key: string) => NumberFieldStream<T> | undefined;
  /**
   * M4 wiring — when true, a streamed field leaves a `{ $staged: index, [STAGED_MARKER]: true }`
   * marker in the document (index into `streamed`, in encounter order) so the
   * caller can bind each staged result to its exact containing object,
   * whatever order the object's fields arrived in. Default: field omitted.
   */
  placeholders?: boolean;
  /**
   * M5 wiring — sees every object member as soon as it is assembled, with its
   * key and the depth of its value. The seam learns the identity of a call
   * (`id` at depth 1, `params.name` at depth 2) from here, before the content
   * it will stage and before any failure can need an answer.
   */
  observe?: (key: string, value: unknown, depth: number, container: string | undefined) => void;
  limits?: Partial<WalkLimits>;
}): Promise<WalkResult<T>> {
  // One `??` per bound: a caller that omits a limit — or forwards it as
  // `undefined`, which the ingestion seam does — keeps the default for that
  // bound instead of disabling it with a spread of explicit `undefined`s.
  const declared = input.limits;
  const limits: WalkLimits = {
    maxDepth: declared?.maxDepth ?? WALK_LIMITS.maxDepth,
    maxKeyChars: declared?.maxKeyChars ?? WALK_LIMITS.maxKeyChars,
    maxMetadataChars: declared?.maxMetadataChars ?? WALK_LIMITS.maxMetadataChars,
    maxTokens: declared?.maxTokens ?? WALK_LIMITS.maxTokens,
    maxNumberChars: declared?.maxNumberChars ?? WALK_LIMITS.maxNumberChars,
    maxArrayItems: declared?.maxArrayItems ?? WALK_LIMITS.maxArrayItems,
    maxStagedFields: declared?.maxStagedFields ?? WALK_LIMITS.maxStagedFields,
  };
  const streamed: T[] = [];
  let metadataChars = 0;
  let tokenCount = 0;

  // Both lifecycles are owned here: the parser is not responsible for the
  // source, and `.pipe()` does not carry a source failure to the destination,
  // so the source is destroyed with the parser and its error is forwarded.
  const upstream = Readable.from(input.bytes);
  const tokens = parserStream(PARSER_OPTIONS);
  upstream.on('error', (failure: Error) => tokens.destroy(failure));
  upstream.pipe(tokens);
  const stop = (failure?: unknown): void => {
    tokens.destroy(failure instanceof Error ? failure : undefined);
    upstream.destroy();
  };
  const iterator = tokens[Symbol.asyncIterator]();
  let lookahead: Token | undefined;
  const invalid = (failure: unknown): never => {
    throw new Error(`JSON request is invalid: ${(failure as Error).message}`);
  };

  const pull = async (): Promise<Token> => {
    if (lookahead !== undefined) {
      const token = lookahead;
      lookahead = undefined;
      return token;
    }
    const step = await iterator.next().catch(invalid);
    if (step.done === true) throw new Error('JSON request ended before the document was complete');
    return step.value as Token;
  };

  const peek = async (): Promise<Token | undefined> => {
    if (lookahead === undefined) {
      const step = await iterator.next().catch(invalid);
      if (step.done !== true) lookahead = step.value as Token;
    }
    return lookahead;
  };

  /** Metadata is bounded in aggregate, whatever shape the request takes. */
  const charge = (chars: number): void => {
    metadataChars += chars;
    if (metadataChars > limits.maxMetadataChars) {
      throw new Error(`JSON metadata exceeds its ${limits.maxMetadataChars}-character bound`);
    }
  };

  /**
   * Every token outside a streamed field is metadata, literals and structural
   * tokens included, so complexity is bounded independently of the characters
   * a document happens to carry.
   */
  const countToken = (): void => {
    tokenCount += 1;
    if (tokenCount > limits.maxTokens) {
      throw new Error(`JSON request exceeds its ${limits.maxTokens}-token complexity bound`);
    }
  };

  // R4 — every index is issued at most once: the set is the walker's own
  // exact-once guard, so a duplicate issuance fails the walk instead of
  // handing one staged reference to two consumers downstream.
  const issuedIndices = new Set<number>();
  const checkStagedFields = (): number => claimStagedIndex(issuedIndices, streamed.length, limits.maxStagedFields);

  /** The string chunks of one streamed field, up to its end token. */
  const fieldChunks = async function* fieldChunks(state: { whole: boolean }): AsyncIterable<string> {
    for (;;) {
      const token = await pull();
      if (token.name === 'stringChunk') {
        yield String(token.value ?? '');
        continue;
      }
      if (token.name === 'endString') {
        state.whole = true;
        return;
      }
      throw new Error(`unexpected ${token.name} inside a JSON string`);
    }
  };

  const readString = async (key: string | undefined): Promise<unknown> => {
    const streamer = key === undefined ? undefined : input.field?.(key);
    if (streamer) {
      const state = { whole: false };
      const index = checkStagedFields();
      streamed.push(await streamer(fieldChunks(state)));
      if (!state.whole) throw new Error(`field ${key} was not consumed whole`);
      return input.placeholders === true ? { $staged: index, [STAGED_MARKER]: true } : undefined;
    }
    let text = '';
    for (;;) {
      countToken();
      const token = await pull();
      if (token.name === 'stringChunk') {
        const piece = String(token.value ?? '');
        charge(piece.length);
        text += piece;
        continue;
      }
      if (token.name === 'endString') return text;
      throw new Error(`unexpected ${token.name} inside a JSON string`);
    }
  };

  const readNumber = async (meta = true): Promise<number> => {
    let text = '';
    for (;;) {
      // A streamed content number is processed, not retained: its tokens are
      // content work and are bounded by the sink's content budget, never by
      // the metadata complexity bound (N1).
      if (meta) countToken();
      const token = await pull();
      if (token.name === 'numberChunk') {
        const piece = String(token.value ?? '');
        // The lexical length of a number is bounded on every path, content
        // arrays included: a streamed byte array must not smuggle a number of
        // unbounded length.
        if (text.length + piece.length > limits.maxNumberChars) {
          throw new Error(`JSON number exceeds its ${limits.maxNumberChars}-character bound`);
        }
        // Streamed byte-array numbers are content: they are bounded by the
        // aggregate content budget, not by the metadata one.
        if (meta) charge(piece.length);
        text += piece;
        continue;
      }
      if (token.name === 'endNumber') {
        const value = Number(text);
        if (!Number.isFinite(value)) throw new Error(`JSON number ${text} is not finite`);
        return value;
      }
      throw new Error(`unexpected ${token.name} inside a JSON number`);
    }
  };

  const readKey = async (): Promise<string> => {
    const start = await pull();
    if (start.name !== 'startKey') throw new Error(`expected an object key, saw ${start.name}`);
    let key = '';
    for (;;) {
      countToken();
      const token = await pull();
      if (token.name === 'stringChunk') {
        const piece = String(token.value ?? '');
        if (key.length + piece.length > limits.maxKeyChars) {
          throw new Error(`JSON key exceeds its ${limits.maxKeyChars}-character bound`);
        }
        charge(piece.length);
        key += piece;
        continue;
      }
      if (token.name === 'endKey') return key;
      throw new Error(`unexpected ${token.name} inside a JSON key`);
    }
  };

  const readValue = async (key: string | undefined, depth: number): Promise<unknown> => {
    if (depth > limits.maxDepth) throw new Error(`JSON nesting exceeds its ${limits.maxDepth}-level depth`);
    countToken();
    const token = await pull();
    if (token.name === 'startString') return readString(key);
    if (token.name === 'startNumber') return readNumber();
    if (token.name in LITERALS) {
      // A literal is a token with a lexical length even though it carries no
      // character data of its own.
      charge(token.name.length);
      return LITERALS[token.name];
    }
    if (token.name === 'startArray') {
      const arrayStreamer = key === undefined ? undefined : input.arrayField?.(key);
      if (arrayStreamer) {
        const state = { whole: false };
        const index = checkStagedFields();
        // A declared byte array is content: it streams to its sink one number
        // at a time and never enters the metadata accounting. The sink bounds
        // the bytes; the metadata budget keeps bounding the document itself.
        const numbers = async function* numbers() {
          for (;;) {
            const next = await peek();
            if (next === undefined) throw new Error('JSON request ended before the document was complete');
            if (next.name === 'endArray') {
              await pull();
              state.whole = true;
              return;
            }
            const head = await pull();
            if (head.name !== 'startNumber') throw new Error(`unexpected ${head.name} inside a streamed byte array`);
            const value = await readNumber(false);
            if (!Number.isInteger(value) || value < 0 || value > 255) {
              throw new Error(`byte array value ${value} is not a byte`);
            }
            yield value;
          }
        };
        streamed.push(await arrayStreamer(numbers()));
        if (!state.whole) throw new Error(`field ${key} was not consumed whole`);
        return input.placeholders === true ? { $staged: index, [STAGED_MARKER]: true } : undefined;
      }
      const items: unknown[] = [];
      for (;;) {
        const next = await peek();
        if (next === undefined) throw new Error('JSON request ended before the document was complete');
        if (next.name === 'endArray') {
          countToken();
          await pull();
          return items;
        }
        if (items.length >= limits.maxArrayItems) {
          throw new Error(`JSON array exceeds its ${limits.maxArrayItems}-item collection bound`);
        }
        items.push(await readValue(undefined, depth + 1));
      }
    }
    if (token.name === 'startObject') {
      // The key this object was read under: what its members are observed
      // against (`params.name` is a member of the object named `params`).
      const container = key;
      const object: Record<string, unknown> = {};
      const seen = new Set<string>();
      for (;;) {
        const upcoming = await peek();
        if (upcoming === undefined) throw new Error('JSON request ended before the document was complete');
        if (upcoming.name === 'endObject') {
          countToken();
          await pull();
          return object;
        }
        if (seen.size >= limits.maxArrayItems) {
          throw new Error(`JSON object exceeds its ${limits.maxArrayItems}-field collection bound`);
        }
        const key = await readKey();
        if (seen.has(key)) throw new Error(`duplicate field ${key} in the JSON request is ambiguous`);
        seen.add(key);
        const value = await readValue(key, depth + 1);
        // A JSON member is an own property, even when its name is one of the
        // inherited ones: assignment alone would invoke the `__proto__`
        // setter, drop the member and pollute nothing but the document's
        // meaning. `defineProperty` keeps ordinary objects (so the assembled
        // document still deep-equals a plain object) with the exact own
        // property the request declared.
        if (value !== undefined) {
          Object.defineProperty(object, key, { value, enumerable: true, configurable: true, writable: true });
        }
        input.observe?.(key, value, depth + 1, container);
      }
    }
    throw new Error(`unexpected ${token.name} in a JSON value`);
  };

  try {
    const document = await readValue(undefined, 0);
    if (await peek() !== undefined) throw new Error('JSON request has trailing content after its document');
    stop();
    return { document, streamed };
  } catch (failure) {
    // Stop reading: an invalid document must not keep pulling the body, and
    // the source is cancelled with the parser rather than left draining.
    await iterator.return?.().catch(() => undefined);
    stop(failure);
    throw failure;
  }
}
