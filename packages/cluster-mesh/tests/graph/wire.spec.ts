import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { GRAPH_WIRE, GRAPH_FEATURES, checkGraphDirectory, graphCanonicalBytes, verifyGraphBytes, type GraphBlock, type GraphDescriptor }
  from '../../src/graph/contract.js';
import { alpha, alphaDigest, safe } from './vectors.js';

const key = 'engram:example-catalog/GAMMA/assertion/growth';
const cross = {
  kind: 'cross', keys: [key], sources: ['engram:example-catalog/ALPHA/record/seed'],
  targets: ['engram:example-catalog/BETA/record/sprout'], predicates: ['develops_into'],
  status: ['confirmed'], evidence: [0], qualifiers: ['{}'],
} as const satisfies GraphBlock;
const canonical = JSON.stringify(cross, Object.keys(cross).sort());
const digest = (bytes: string) => createHash('sha256').update(bytes).digest('hex');
const descriptor: GraphDescriptor = {
  slot: 0, owner: 2, kind: 'cross', chunk: 0, first: key, last: key, count: 1,
  required: true, byteLength: Buffer.byteLength(canonical), sha256: digest(canonical),
};
const header = { wire: GRAPH_WIRE, minor: 0, requiredFeatures: GRAPH_FEATURES, blocks: [descriptor] };
it('should freeze the synthetic owner, canonical form and safe UTF-8 bytes', () => {
  expect(GRAPH_WIRE).toBe('mesh.graph/1');
  expect(GRAPH_FEATURES).toEqual(['lexical', 'nodes', 'local', 'cross', 'incident', 'redirects', 'destinations', 'evidence']);
  expect(digest(alpha)).toBe(alphaDigest);
  expect(JSON.parse(safe)).toEqual({ ['__proto__']: 1, z: [0, 3], text: 'é🌱</script>&\u2028\u2029' });
  expect(digest(canonical)).toBe('78f17d6dfc5242f737c2b3f67cefe4d00200b7110f2a290638fa28c7be27f495');
  expect(graphCanonicalBytes(cross)).toEqual(new TextEncoder().encode(canonical));
  expect(verifyGraphBytes(graphCanonicalBytes(cross), descriptor)).toEqual(cross);
  expect(digest(safe)).toBe('9a1c7a142941b8ef0d240e857f68f540ba0d63ffb0ecc81cd45684e72abdcc4a');
  checkGraphDirectory(header, 3);
  checkGraphDirectory({ ...header, minor: 1 }, 3);
});
it.each([
  { wire: 'mesh.graph/2' }, { minor: -1 }, { minor: 0.5 }, { requiredFeatures: ['future'] },
  { requiredFeatures: ['local', 'local'] }, { requiredFeatures: [null] }, { requiredFeatures: 'cross' }, { requiredFeatures: Array(1) },
])('should reject unsupported headers %#', change => {
  expect(() => checkGraphDirectory({ ...header, ...change }, 3)).toThrow('unsupported_version');
});
it.each([
  { slot: -1 }, { slot: 'https://invalid.example' }, { owner: 3 }, { owner: -1 }, { owner: 0.1 },
  { chunk: -1 }, { chunk: 2 ** 32 }, { kind: 'future' }, { first: '' }, { last: 'a' },
  { last: '\udfff' }, { last: 7 }, { count: -1 }, { count: 2 ** 31 }, { required: 0 }, { byteLength: 0 },
  { byteLength: 262145 }, { byteLength: 1.2 }, { sha256: 'a'.repeat(63) },
  { sha256: 'A'.repeat(64) }, { url: 'https://invalid.example' },
])('should reject malformed block descriptors %#', change => {
  expect(() => checkGraphDirectory({ ...header, blocks: [{ ...descriptor, ...change }] }, 3))
    .toThrow('integrity_failure');
});
it('should bound directory allocation and reject duplicate slots', () => {
  for (const blocks of [[descriptor, { ...descriptor, chunk: 1 }], [descriptor, { ...descriptor, slot: 1 }], [null], Array(2 ** 24), {}]) {
    expect(() => checkGraphDirectory({ ...header, blocks }, 3)).toThrow('integrity_failure');
  }
  expect(() => checkGraphDirectory(header, Infinity)).toThrow('integrity_failure');
});
