import { describe, expect, it } from 'vitest';
import * as keysModule from '../src/keys.js';
import {
  KDF_PASSPHRASE,
  KDF_PSK,
  PSK_BYTES,
  SCRYPT_PARAMS,
  createTransferKeys,
  derivePassphraseKey,
  deriveTransferKey,
  generatePsk,
} from '../src/keys.js';

/** Fixed throwaway fixture keys: never a real secret, never printed. */
const FIXTURE_PSK = new Uint8Array(PSK_BYTES).fill(7);
const FIXTURE_PASSPHRASE = 'correct horse battery staple';
const SALT = new Uint8Array(32).fill(4);

describe('generated pre-shared key', () => {
  it('is 32 random bytes, distinct per call', () => {
    const first = generatePsk();
    const second = generatePsk();
    expect(first).toHaveLength(32);
    expect(second).toHaveLength(32);
    expect(first).not.toEqual(second);
  });
});

describe('HKDF pre-shared key derivation', () => {
  it('derives a deterministic 32-byte key from the same secret and salt', async () => {
    const first = await deriveTransferKey({ kdfId: KDF_PSK, psk: FIXTURE_PSK, salt: SALT });
    const again = await deriveTransferKey({ kdfId: KDF_PSK, psk: FIXTURE_PSK, salt: SALT });
    expect(first).toHaveLength(32);
    expect(first).toEqual(again);
  });

  it('is salt-sensitive', async () => {
    const first = await deriveTransferKey({ kdfId: KDF_PSK, psk: FIXTURE_PSK, salt: SALT });
    const resalted = await deriveTransferKey({
      kdfId: KDF_PSK,
      psk: FIXTURE_PSK,
      salt: new Uint8Array(32).fill(5),
    });
    expect(first).not.toEqual(resalted);
  });

  it('rejects a pre-shared key that is not 32 bytes', async () => {
    await expect(
      deriveTransferKey({ kdfId: KDF_PSK, psk: new Uint8Array(31), salt: SALT }),
    ).rejects.toMatchObject({ code: 'bad-psk-length' });
    const missingPsk = { kdfId: KDF_PSK, salt: SALT } as { kdfId: number; salt: Uint8Array };
    await expect(deriveTransferKey(missingPsk)).rejects.toMatchObject({ code: 'bad-psk-length' });
  });

  it('rejects an unknown kdf id', async () => {
    const unknown = { kdfId: 0x7f, psk: FIXTURE_PSK, salt: SALT } as { kdfId: number; salt: Uint8Array };
    await expect(deriveTransferKey(unknown)).rejects.toMatchObject({ code: 'bad-kdf-id' });
  });
});

describe('scrypt passphrase derivation', () => {
  it('uses the declared cost parameters', () => {
    expect(SCRYPT_PARAMS).toEqual({ N: 65536, r: 8, p: 1, maxmem: 128 * 1024 * 1024 });
  });

  it('derives a deterministic 32-byte key', async () => {
    const first = await derivePassphraseKey(FIXTURE_PASSPHRASE, SALT);
    const again = await derivePassphraseKey(FIXTURE_PASSPHRASE, SALT);
    expect(first).toHaveLength(32);
    expect(again).toEqual(first);
  });

  it('is passphrase-sensitive and salt-sensitive', async () => {
    const reference = await derivePassphraseKey(FIXTURE_PASSPHRASE, SALT);
    const otherPassphrase = await derivePassphraseKey('wrong horse battery staple', SALT);
    const otherSalt = await derivePassphraseKey(FIXTURE_PASSPHRASE, new Uint8Array(32).fill(6));
    expect(otherPassphrase).not.toEqual(reference);
    expect(otherSalt).not.toEqual(reference);
  });

  it('rejects an empty passphrase', async () => {
    await expect(derivePassphraseKey('   ', SALT)).rejects.toMatchObject({ code: 'bad-passphrase' });
  });

  it('feeds the frame codec through the passphrase kdf id', async () => {
    const keys = await createTransferKeys(
      { passphrase: FIXTURE_PASSPHRASE },
      {
        salt: SALT,
        nonceBase: new Uint8Array(12).fill(2),
        transferId: new Uint8Array(6).fill(3),
      },
    );
    expect(keys.kdfId).toBe(KDF_PASSPHRASE);
    expect(keys.key).toEqual(await derivePassphraseKey(FIXTURE_PASSPHRASE, SALT));
  });
});

describe('v1 key surface', () => {
  it('ships the generated pre-shared key path only', () => {
    expect(Object.hasOwn(keysModule, 'derivePassphraseKey')).toBe(false);
    expect(Object.hasOwn(keysModule, 'KDF_PASSPHRASE')).toBe(false);
    expect(Object.hasOwn(keysModule, 'SCRYPT_PARAMS')).toBe(false);
  });

  it('rejects the deferred passphrase kdf id as unknown', async () => {
    const deferred = { kdfId: 0x01, psk: FIXTURE_PSK, salt: SALT } as {
      kdfId: number;
      salt: Uint8Array;
    };
    await expect(deriveTransferKey(deferred)).rejects.toMatchObject({ code: 'bad-kdf-id' });
  });
});
