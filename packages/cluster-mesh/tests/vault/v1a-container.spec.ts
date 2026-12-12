// V1a container atomic write (erratum r4 section 3, V1a row: atomic visibility
// of the stored container). The write path is exercised through its
// fault-injection seam, so a short, stalled or unflushed write is proven never
// to replace a valid container. Only synthetic content appears here.
import { readFileSync, readdirSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  encodeVaultBase64, parseVaultContainer, serializeVaultContainer, VAULT_KEK_SALT_BYTES, writeVaultContainerFile,
  type VaultContainerDocument,
} from '../../src/vault/container.js';
import { sealVaultBytes, VAULT_KEK_CHECK_PLAINTEXT, VAULT_KEY_BYTES } from '../../src/vault/seal.js';

let directory = '';
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'cm-vault-container-'));
});
afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

const containerPath = (): string => join(directory, 'vault.container');
/** Temporary siblings: the atomic write must never leave one behind. */
const temporaryFiles = (): string[] => readdirSync(directory).filter((name) => name.endsWith('.tmp'));

describe('V1a container atomic write', () => {
  const PREVIOUS = '{"format":"cm-vault-container/v1","marker":"previous"}';
  /** A container-shaped payload several short writes wide. */
  const NEXT = `{"format":"cm-vault-container/v1","marker":"next","filler":"${'a'.repeat(4096)}"}`;

  it('writes every byte when the descriptor accepts only short writes', () => {
    const accepted: number[] = [];
    writeVaultContainerFile(containerPath(), NEXT, {
      write: (handle, buffer, offset, length) => {
        const chunk = Math.min(length, 7);
        accepted.push(chunk);
        return writeSync(handle, buffer, offset, chunk);
      },
    });
    // A single unchecked write would stop here instead of looping to the end.
    expect(accepted.length).toBeGreaterThan(1);
    expect(readFileSync(containerPath(), 'utf8')).toBe(NEXT);
    expect(temporaryFiles()).toEqual([]);
  });

  it('refuses a write that stops making progress and keeps the previous container', () => {
    writeFileSync(containerPath(), PREVIOUS);
    expect(() => writeVaultContainerFile(containerPath(), NEXT, { write: () => 0 })).toThrow();
    expect(readFileSync(containerPath(), 'utf8')).toBe(PREVIOUS);
    expect(temporaryFiles()).toEqual([]);
  });

  it('refuses a write that claims more bytes than it was given', () => {
    writeFileSync(containerPath(), PREVIOUS);
    // A writer cannot accept more than the bytes it was handed: trusting such
    // a count would end the loop early and publish a container that was never
    // written.
    expect(() => writeVaultContainerFile(containerPath(), NEXT, { write: (handle, buffer, offset, length) => length + 1 }))
      .toThrow();
    expect(readFileSync(containerPath(), 'utf8')).toBe(PREVIOUS);
    expect(temporaryFiles()).toEqual([]);
  });

  it('never publishes a container whose bytes were not flushed first', () => {
    writeFileSync(containerPath(), PREVIOUS);
    let flushes = 0;
    expect(() => writeVaultContainerFile(containerPath(), NEXT, {
      fsync: () => {
        flushes += 1;
        throw new Error('simulated flush failure');
      },
    })).toThrow();
    expect(flushes).toBe(1);
    expect(readFileSync(containerPath(), 'utf8')).toBe(PREVIOUS);
    expect(temporaryFiles()).toEqual([]);
  });

  it('writes a new container owner-only with no temporary file left behind', () => {
    writeVaultContainerFile(containerPath(), NEXT);
    expect(readFileSync(containerPath(), 'utf8')).toBe(NEXT);
    expect(statSync(containerPath()).mode & 0o777).toBe(0o600);
    expect(temporaryFiles()).toEqual([]);
  });
});

describe('V1a container envelope widths', () => {
  const key = new Uint8Array(VAULT_KEY_BYTES).fill(0x2a);
  const sealedEnvelope = (plaintext: Uint8Array, aad: string): string =>
    encodeVaultBase64(sealVaultBytes(key, plaintext, aad));
  /** Every envelope here wraps one fixed-width plaintext, like the real ones. */
  const document = (): VaultContainerDocument => ({
    vaultId: 'vault-synthetic-22',
    hostGeneration: 1,
    salt: encodeVaultBase64(new Uint8Array(VAULT_KEK_SALT_BYTES).fill(0x11)),
    kekCheck: sealedEnvelope(Buffer.from(VAULT_KEK_CHECK_PLAINTEXT, 'utf8'), 'verifier'),
    wallets: [{ walletId: 'wallet-a', wrappedWek: sealedEnvelope(new Uint8Array(VAULT_KEY_BYTES).fill(0x22), 'wek') }],
    versions: [],
  });
  const parses = (text: string): boolean => parseVaultContainer(text) !== undefined;

  it('pins the fixed verifier plaintext width the closed format assumes', () => {
    expect(Buffer.byteLength(VAULT_KEK_CHECK_PLAINTEXT, 'utf8')).toBe(21);
  });

  it('accepts a container whose envelopes are all the fixed sealed width', () => {
    expect(parses(serializeVaultContainer(document()))).toBe(true);
  });

  it('refuses a verifier or a wrapped wallet key of any other envelope width', () => {
    const base = document();
    // 40 bytes fits the old nonce..key window but cannot hold a fixed-width
    // plaintext, so no writer of this format can ever produce it.
    const impossible = encodeVaultBase64(new Uint8Array(40).fill(0x33));
    expect(parses(serializeVaultContainer({ ...base, kekCheck: impossible }))).toBe(false);
    expect(parses(serializeVaultContainer({
      ...base, wallets: [{ walletId: 'wallet-a', wrappedWek: impossible }],
    }))).toBe(false);
  });

  it('refuses a version key envelope of any other width', () => {
    const base = document();
    const version = {
      walletId: 'wallet-a', secretId: 'secret-a', version: 1, bucketBytes: 1024,
      wrappedDek: sealedEnvelope(new Uint8Array(VAULT_KEY_BYTES).fill(0x44), 'dek'),
      ciphertext: encodeVaultBase64(new Uint8Array(1024 + 28).fill(0x55)),
    };
    expect(parses(serializeVaultContainer({ ...base, versions: [version] }))).toBe(true);
    expect(parses(serializeVaultContainer({
      ...base, versions: [{ ...version, wrappedDek: encodeVaultBase64(new Uint8Array(44).fill(0x66)) }],
    }))).toBe(false);
  });
});
