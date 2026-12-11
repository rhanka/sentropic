# Changelog

## 0.1.1

- Replace the `jose` `KeyLike` type (removed in jose 6) with the exported concrete `TokenKey` union (`CryptoKey | KeyObject`), accepted by `jwtVerify` on both majors; `TokenKeySource.resolveKey` now returns `TokenKey | Uint8Array`. Runtime verification behavior is unchanged.
- Widen the `jose` peer range to `^5.10.0 || ^6.0.0`, proven by this package's typecheck and tests on jose 6.2.18 (`JOSE_VERSION=6.2.18`); the default gate stays on jose 5.10.0.
