// Packed-declaration contract check for consumers without Node or DOM typings.
// Compiled in an isolated temp package against the packed `@sentropic/oauth-verify`
// tarball with only `jose` installed (no `@types/node`, `"types": []`, `"lib": ["ES2022"]`).
import { importJWK, type JWK } from 'jose';
import {
  fromJwksPort,
  fromRemoteJwks,
  verifyAccessToken,
  verifyDpopProof,
  type AccessTokenClaims,
  type StructuralKey,
  type TokenKey,
  type TokenKeySource,
} from '@sentropic/oauth-verify';

export const structuralKey: TokenKey = { type: 'public' };
export const structuralAlias: StructuralKey = structuralKey;

export const sourceFromJwk = (jwk: JWK, alg: string): TokenKeySource => ({
  async resolveKey(): Promise<TokenKey | Uint8Array> {
    return importJWK(jwk, alg);
  },
});

export const verifyWithRemote = (token: string, jwksUri: string): Promise<AccessTokenClaims> =>
  verifyAccessToken({ token, keySource: fromRemoteJwks(jwksUri) });

export { fromJwksPort, verifyDpopProof };
