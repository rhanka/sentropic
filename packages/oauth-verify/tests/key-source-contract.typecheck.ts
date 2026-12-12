// Type-level contract test for the published key-source port (REVIEW-m1c-r3
// N2). `TokenKeySource.resolveKey` shipped in 0.1.x as
// `Promise<KeyLike | Uint8Array>` with jose 5's structural
// `KeyLike = { type: string }`; jose 6 removed that name. This file is compiled
// by `make typecheck-oauth-verify` under BOTH majors (JOSE_VERSION) and pins
// that every shape a 0.1.x consumer could produce still satisfies the port, and
// that the port's result still feeds a jose-typed call site.
//
// It is deliberately not a `*.test.ts`: `node --test`/vitest strip types, so only
// the compiler can assert assignability.
import type { KeyObject } from 'node:crypto';
import { importJWK, type JWK } from 'jose';

import type { StructuralKey, TokenKey, TokenKeySource } from '../src/index.js';

// How a 0.1.x consumer spelled the key: jose 5's `KeyLike`.
type KeyLike = { type: string };

// Downstream implementation written against jose 5: it returns jose's own
// `importJWK` result, so its return type is `KeyLike | Uint8Array` there and the
// concrete key union on jose 6. Both must satisfy the port.
export const fromJose5KeySource = (record: { publicJwk: JWK; alg: string }): TokenKeySource => ({
  async resolveKey(header): Promise<KeyLike | Uint8Array> {
    if (!header.alg) throw new Error('alg is required');
    return importJWK(record.publicJwk, record.alg);
  },
});

// Downstream implementation written against jose 6: it targets the concrete keys.
export const fromConcreteKeySource = (key: CryptoKey): TokenKeySource => ({
  async resolveKey(): Promise<CryptoKey> {
    return key;
  },
});

// A caller keeps consuming the port the way 0.1.x allowed: the resolved key is
// assignable to the jose 5 key shape, and the optional secret form survives.
export const consume = async (source: TokenKeySource): Promise<KeyLike | Uint8Array> =>
  source.resolveKey({ alg: 'EdDSA', kid: 'kid-1' });

// The concrete jose 6 key shapes must satisfy the exported union, and the
// structural member must still be a valid `TokenKey` on its own.
export const concreteCryptoKey: TokenKey = {} as CryptoKey;
export const concreteKeyObject: TokenKey = {} as KeyObject;
export const structuralKey: TokenKey = { type: 'secret' };

