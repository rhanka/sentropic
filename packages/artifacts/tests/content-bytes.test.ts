/**
 * Content travels as bytes the package made itself. The refusals of the list form stay, a caller
 * never sends a typed array, and the memory added follows the size of the content.
 */
import { getHeapStatistics } from 'node:v8';
import { describe, expect, it } from 'vitest';
import { compileArtifactsProfile, RADAR_ARTIFACTS_PROFILE } from '../src/profile/index.js';
import { createArtifactCommand, createRadarKeyDerivation } from '../src/server/command-identity.js';

const MIB = 1024 * 1024;
const input = structuredClone(RADAR_ARTIFACTS_PROFILE);
Object.assign(input.operations.find((entry) => entry.operation === 'publish')!.limits,
  { maxDecodedFileBytes: 32 * MIB, maxDecodedTotalBytes: 32 * MIB });
const profile = compileArtifactsProfile(input);
const host = { storageScopeId: 'scope-1', actorId: 'user-sub-1' };
const derivation = createRadarKeyDerivation({ storageScopeId: host.storageScopeId, actorIds: [host.actorId] });
const args = (content: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  artifactId: '123e4567-e89b-12d3-a456-426614174000', idempotencyKey: 'key',
  files: [{ path: 'index.html', mimeType: 'text/html', ...content }], ...extra });
const command = (value: unknown) => createArtifactCommand(profile, 'artifacts_publish', value, host, derivation);
const bytesOf = (value: { files?: unknown }) => (value.files as { bytes: Uint8Array }[])[0].bytes;
const refused = expect.objectContaining({ category: 'invalid_request', publicCode: 'invalid_request', status: 400 });

describe('content bytes', () => {
  it.each([
    ['a value over 255', [1, 256]], ['a negative value', [-1]], ['a fraction', [1.5]], ['a nested list', [[1]]],
    ['a string', ['1']], ['null', [null]], ['a boolean', [true]], ['NaN', [Number.NaN]], ['a hole', new Array(1)],
    ['a large integer with a low byte', [2 ** 32 + 5]], ['an object', { 0: 1, length: 1 }], ['no list', 'a'],
    ['a typed array', Uint8Array.of(1)], ['a buffer', Buffer.from('a')], ['an empty typed array', new Uint8Array()],
    ['an array buffer', new ArrayBuffer(1)],
  ])('should refuse %s as bytes', (_name, bytes) => {
    expect(() => profile.validate('artifacts_publish', args({ bytes }))).toThrowError(refused);
    expect(() => command(args({ bytes }))).toThrowError(refused);
    expect(profile.validators.validateFileEntry(args({ bytes }).files[0])).toBe(false);
  });

  it('should refuse a list longer than any release before reserving memory for it', () => {
    const before = process.memoryUsage().arrayBuffers;
    expect(() => profile.validate('artifacts_publish', args({ bytes: new Array(64 * MIB + 1) }))).toThrowError(refused);
    expect(() => profile.validate('artifacts_publish', args({ bytes: new Array(2 ** 31) }))).toThrowError(refused);
    expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(MIB);
  });

  it('should accept the bytes of a validated publication again, and only where content stands', () => {
    const normalized = profile.validate('artifacts_publish', args({ text: 'é' }));
    const bytes = bytesOf(normalized);
    expect(bytes).toEqual(Uint8Array.of(195, 169));
    expect(profile.validate('artifacts_publish', normalized)).toEqual(normalized);
    expect(command(normalized).identity).toEqual(command(args({ text: 'é' })).identity);
    expect(() => profile.validate('artifacts_publish', args({ bytes: bytes.subarray(0, 1) }))).toThrowError(refused);
    expect(() => profile.validate('artifacts_publish', args({ text: bytes }))).toThrowError(refused);
    expect(() => profile.validate('artifacts_publish', args({ text: 'a' }, { profile: { a: bytes } }))).toThrowError(refused);
    expect(() => profile.validate('artifacts_publish', args({ text: 'a' }, { files: bytes }))).toThrowError(refused);
  });

  it('should give each validated value and command its own bytes, in a frozen structure', () => {
    const list = [1, 2, 3];
    const first = profile.validate('artifacts_publish', args({ bytes: list }));
    const second = profile.validate('artifacts_publish', first);
    const effective = command(first);
    list[0] = 9;
    bytesOf(first)[1] = 9;
    expect(bytesOf(second)).toEqual(Uint8Array.of(1, 2, 3));
    expect(bytesOf(effective.payload)).toEqual(Uint8Array.of(1, 2, 3));
    expect(bytesOf(second).buffer.byteLength).toBe(3);
    expect(Object.isFrozen((effective.payload.files as unknown[])[0])).toBe(true);
    expect(() => { (effective.payload.files as { bytes: unknown }[])[0].bytes = Uint8Array.of(9); }).toThrow(TypeError);
  });

  it.each([
    // Decoded from a buffer, so that the string is flat before the measure, as a parsed request is.
    ['text', { text: Buffer.alloc(4 * MIB, '<p>0123456789</p>').toString('utf8') }],
    ['bytes', { bytes: Array.from({ length: 4 * MIB }, (_, i) => i % 256) }],
    // On Node 26, 0.4 for the text and 0.25 for the list. With lists of numbers it was 447 and 497, so the
    // bound leaves room for another engine and still catches one list rebuilt from the content.
  ])('should add less than two heap bytes per byte of %s', (_name, content) => {
    const value = args(content);
    command(args({ text: 'warm up' }));
    const allocated = () => (getHeapStatistics() as unknown as { total_allocated_bytes: number }).total_allocated_bytes;
    const before = allocated();
    expect(before).toBeGreaterThan(0);
    command(value);
    expect((allocated() - before) / (4 * MIB)).toBeLessThan(2);
  });
});
