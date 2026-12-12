// CM-VAULT V1a sealing primitives (design r3 section 5.2; erratum r4 section
// 3): AES-256-GCM with a self-contained nonce, HKDF-SHA256 derivation of the
// instance KEK with its own key domain, and the KEK verifier that binds the
// vault identity and host generation. A caller gets `undefined` for every
// unauthenticated input, so no branch can distinguish a wrong key from an
// edited blob. No key material or plaintext leaves this module through an
// error, a reason or a log.
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { VAULT_CONTAINER_SCHEMA, VAULT_GCM_NONCE_BYTES, VAULT_GCM_TAG_BYTES } from './container.js';

/** Width of the vault master key and of every key derived or wrapped from it. */
export const VAULT_KEY_BYTES = 32;
const KEK_INFO = 'cm-vault/v1a/kek/v1';
/** Fixed verifier plaintext: the AEAD tag proves the KEK, the content proves
 * which verifier slot was opened. */
export const VAULT_KEK_CHECK_PLAINTEXT = 'cm-vault-kek-check/v1';

/** Seal a buffer as `nonce | ciphertext | tag`, binding the AAD. */
export const sealVaultBytes = (key: Uint8Array, plaintext: Uint8Array, aad: string): Uint8Array => {
  const nonce = randomBytes(VAULT_GCM_NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const sealed = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  return new Uint8Array(Buffer.concat([nonce, sealed]));
};

/** Reverse `sealVaultBytes`: one uniform `undefined` for a truncated blob, a
 * wrong key or a wrong AAD. */
export const openVaultBytes = (key: Uint8Array, sealed: Uint8Array, aad: string): Uint8Array | undefined => {
  if (sealed.byteLength < VAULT_GCM_NONCE_BYTES + VAULT_GCM_TAG_BYTES) return undefined;
  const nonce = sealed.subarray(0, VAULT_GCM_NONCE_BYTES);
  const tag = sealed.subarray(sealed.byteLength - VAULT_GCM_TAG_BYTES);
  const body = sealed.subarray(VAULT_GCM_NONCE_BYTES, sealed.byteLength - VAULT_GCM_TAG_BYTES);
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(tag);
    return new Uint8Array(Buffer.concat([decipher.update(body), decipher.final()]));
  } catch {
    return undefined;
  }
};

/** The instance KEK: HKDF-SHA256 over the released VMK and the container salt,
 * under a key domain of its own. */
export const deriveVaultKek = (vmk: Uint8Array, salt: Uint8Array): Uint8Array =>
  new Uint8Array(hkdfSync('sha256', Buffer.from(vmk), Buffer.from(salt), KEK_INFO, VAULT_KEY_BYTES));

/** Additional authenticated data of the verifier: it binds the vault identity
 * and host generation, so an edited identity refuses where the key is known. */
export const vaultKekCheckAad = (vaultId: string, hostGeneration: number): string =>
  JSON.stringify([VAULT_KEK_CHECK_PLAINTEXT, VAULT_CONTAINER_SCHEMA, vaultId, hostGeneration]);

/** AAD of a wallet WEK envelope: the wallet identity and vault. */
export const vaultWalletWekAad = (vaultId: string, walletId: string): string =>
  JSON.stringify(['cm-vault/wallet-wek/v1', VAULT_CONTAINER_SCHEMA, vaultId, walletId]);

/** AAD of a version DEK envelope: the exact immutable version identity. */
export const vaultVersionDekAad = (vaultId: string, walletId: string, secretId: string, version: number): string =>
  JSON.stringify(['cm-vault/version-dek/v1', VAULT_CONTAINER_SCHEMA, vaultId, walletId, secretId, version]);

/** AAD of a sealed value: the immutable identity fields design r3 section 5.2
 * requires the secret ciphertext to authenticate (schema, vault, wallet, secret
 * and version), so a moved or renamed record never opens. */
export const vaultSecretRecordAad = (vaultId: string, walletId: string, secretId: string, version: number): string =>
  JSON.stringify(['cm-vault/secret/v1', VAULT_CONTAINER_SCHEMA, vaultId, walletId, secretId, version]);
