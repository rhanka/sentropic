import { canonicalJson, sha256 as graphSha256 } from '../shared/canonical.js';

export const GRAPH_WIRE = 'mesh.graph/1';
export const GRAPH_FEATURES = Object.freeze(['lexical', 'nodes', 'local', 'cross', 'incident',
  'redirects', 'destinations', 'evidence'] as const);
export const GRAPH_BLOCK_BYTES = Object.freeze({ target: 128 * 1024, max: 256 * 1024 });
type Strings = readonly string[];
type Slots = readonly number[];
type Feature = typeof GRAPH_FEATURES[number];
export type GraphPin = Readonly<{
  namespace: string;
  pin: Readonly<{ id: string; version: string; contentDigest: string }>;
}> & (Readonly<{ kind: 'guardian' }> | Readonly<{ kind: 'catalog'; verificationMethod: string }>);

/** Slots are zero-based. Key bounds are inclusive in UTF-16 order. */
export type GraphDescriptor = Readonly<{
  slot: number; owner: number; kind: Feature; chunk: number; first: string; last: string;
  count: number; required: boolean; byteLength: number; sha256: string;
}>;
export type GraphManifest = Readonly<{
  wire: typeof GRAPH_WIRE; minor: number; requiredFeatures: readonly Feature[];
  semantic: string; normalization: string; ranking: Readonly<Record<string, string | number>>;
  partition: string; snapshot: string; roots: Slots; overlays: Slots; pins: readonly GraphPin[];
  dependencies: readonly Slots[]; coverage: Readonly<Partial<Record<Feature, number>>>;
  blocks: readonly GraphDescriptor[];
}>;

type Claims = {
  keys: Strings; predicates: Strings; status: Strings; evidence: Slots; qualifiers: Strings;
};
export type GraphBlock = Readonly<
  | { kind: 'lexical'; strings: Strings; keys: Strings; names: Slots; kinds: Slots; extras: Slots;
      sourceOrdinals: Slots; destinations: Slots; subjects: readonly Slots[];
      dictionary: Strings; postings: readonly Slots[] }
  | { kind: 'nodes'; keys: Strings; labels: Strings; evidence: Slots }
  | (Claims & { kind: 'local'; sources: Slots; targets: Slots; forwardOffsets: Slots;
      reverseOffsets: Slots; reverseRows: Slots })
  | (Claims & { kind: 'cross'; sources: Strings; targets: Strings })
  | { kind: 'incident'; endpoints: Strings; directions: readonly ('in' | 'out')[];
      blocks: Slots; rows: Slots }
  | { kind: 'redirects'; keys: Strings; targets: Strings }
  | { kind: 'destinations'; parts: Slots; fragments: Strings }
  | { kind: 'evidence'; destinations: Slots; locators: Strings }
>;

export class GraphWireError extends Error {
  constructor(readonly code: 'unsupported_version' | 'integrity_failure') { super(code); }
}
function uint(n: number, max = 0xffffffff) { return Number.isInteger(n) && n >= 0 && n <= max; }
const fields = ['slot', 'owner', 'kind', 'chunk', 'first', 'last', 'count', 'required', 'byteLength', 'sha256'];
/** Preflight parsed JSON before allocating columns. New minors must declare every required feature. */
export function checkGraphDirectory(input: unknown, pinCount: number): void {
  const header = input as GraphManifest;
  if (header?.wire !== GRAPH_WIRE || !uint(header.minor) || !Array.isArray(header.requiredFeatures)
    || header.requiredFeatures.length > GRAPH_FEATURES.length) throw new GraphWireError('unsupported_version');
  if (new Set(header.requiredFeatures).size !== header.requiredFeatures.length)
    throw new GraphWireError('unsupported_version');
  for (const feature of header.requiredFeatures) {
    if (!GRAPH_FEATURES.includes(feature)) throw new GraphWireError('unsupported_version');
  }
  const { blocks } = header;
  if (!uint(pinCount, 65535) || !Array.isArray(blocks) || blocks.length > 65535)
    throw new GraphWireError('integrity_failure');
  const slots = new Set<number>();
  const chunks = new Set<string>();
  for (const block of blocks) {
    if (!block || Object.keys(block).length !== fields.length || !fields.every(k => Object.hasOwn(block, k))
      || !uint(block.slot, 65534) || slots.has(block.slot) || !uint(block.owner, pinCount - 1)
      || !GRAPH_FEATURES.includes(block.kind) || !uint(block.chunk) || typeof block.required !== 'boolean'
      || typeof block.first !== 'string' || !block.first || typeof block.last !== 'string' || block.first > block.last
      || /[\ud800-\udfff]/u.test(block.first) || /[\ud800-\udfff]/u.test(block.last)
      || !uint(block.byteLength, GRAPH_BLOCK_BYTES.max) || !block.byteLength || !uint(block.count, block.byteLength)
      || typeof block.sha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(block.sha256))
      throw new GraphWireError('integrity_failure');
    const chunk = [block.owner, block.kind, block.chunk].join('/');
    if (chunks.has(chunk)) throw new GraphWireError('integrity_failure');
    chunks.add(chunk);
    slots.add(block.slot);
  }
}

export { graphSha256 };
function corrupt(): never { throw new GraphWireError('integrity_failure'); }
function safeJson(value: unknown): string {
  return canonicalJson(value, corrupt, Number.isSafeInteger).replace(/[<>&\u2028\u2029]/gu,
    c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}
export function graphCanonicalBytes(value: unknown): Uint8Array {
  return new TextEncoder().encode(safeJson(value));
}

/** Use an independently bound receipt for the manifest and its descriptors for individual blocks. */
export function verifyGraphBytes(bytes: Uint8Array, expected: Pick<GraphDescriptor, 'byteLength' | 'sha256'>): unknown {
  if (!(bytes instanceof Uint8Array) || !bytes.byteLength || bytes.byteLength > GRAPH_BLOCK_BYTES.max
    || bytes.byteLength !== expected?.byteLength) return corrupt();
  const copy = new Uint8Array(bytes);
  if (graphSha256(copy) !== expected.sha256) return corrupt();
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(copy);
    const value: unknown = JSON.parse(text);
    if (safeJson(value) === text) return value;
  } catch { return corrupt(); }
  return corrupt();
}
