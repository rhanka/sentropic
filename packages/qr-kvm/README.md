# @sentropic/qr-kvm

Dependency-free codec core for encrypted QR-video file export across an operator-controlled KVM console, Node.js `>=22.0.0`.

Private package: the core codec only (design lots 1-3). The QR renderer, the video/`ffmpeg` pipelines and the CLI are later lots.

## Guarantees

- **Zero runtime dependency**: Node built-ins only (`node:crypto`, `node:zlib`); no npm package, no native addon, no Python.
- **Zero key material in band**: keys, passphrases and key hints never appear in a frame, a manifest or a log line.
- **Per-frame authentication before decoding**: every frame is an AES-256-GCM record whose clear header is the AAD, so a blurred, torn or forged frame is rejected before it can poison the fountain decoder.
- **Deterministic fountain code**: `xoshiro128**` PRNG seeded per droplet, robust soliton degrees, systematic `1..K` prefix, neighbour lists derived from `ltSeed` and never sent on the wire.
- **Bounded, verifiable recovery**: degree-1 peeling plus `GF(2)` elimination on the residual system, then a SHA-256 check against the authenticated manifest.

## Wire layout

| Record | Clear header (AAD) | Sealed payload |
| --- | --- | --- |
| Manifest (`frameType = 0x01`, `frameSeq = 0`) | `magicVer` (2) `frameType` (1) `kdfId` (1) `transferId` (6) `salt` (32) `nonceBase` (12) `frameSeq` (4) = 58 B | `fileSize` `paddedSize` `compression` `blockSize` `blockCount` `sha256` `basename` + 16 B tag |
| Droplet (`frameType = 0x02`, `frameSeq >= 1`) | `magicVer` (2) `frameType` (1) `flags` (1) `transferId` (6) `frameSeq` (4) = 14 B | `ltSeed` (4) `ltDegree` (2) `xorBlock` + 16 B tag |

The droplet nonce is `nonceBase XOR (0x0000000000000000 || frameSeq)`. The manifest is sealed once at `frameSeq = 0` and retransmitted byte-identically, so no `(key, nonce)` pair ever seals two distinct plaintexts.

## Entrypoints

- `@sentropic/qr-kvm` — key derivation (`generatePsk`, `createTransferKeys`, `deriveTransferKey`, `derivePassphraseKey`), transfer secrets, manifest/droplet seal and open, Base45, PRNG, robust soliton sampler, systematic droplet generator, hybrid decoder (`LtDecoder`) and padding helpers (`paddedLength`, `padToBuckets`, `stripPadding`, `sha256`, `verifySha256`).

## Tests

Fixtures use throwaway keys and fixed seeds; no test prints a secret. Tests run on vitest with `--environment node` against an ephemeral tool graph, so the package itself keeps zero dependency.
