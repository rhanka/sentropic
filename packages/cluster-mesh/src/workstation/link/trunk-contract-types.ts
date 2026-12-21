/**
 * Contract provider interfaces extracted verbatim from h2a
 * `remote-agent/trunk-client.ts:252-310` so `trunk-contract.ts` compiles and
 * exports without pulling in the 2,523-line `trunk-client.ts` (sequenced in
 * the follow-up PR-S-CM3 before PR-H2).
 */
import type {
  CatalogueDelta,
  CatalogueSessionRow,
  CatalogueSnapshotEnd,
  CatalogueSnapshotPart,
  TrunkAuthPayload,
  TrunkRecord,
} from './types.js';

export interface TrunkInstanceBindPayload {
  readonly meshId: string;
  readonly endpoint: string;
  readonly tenantId: string;
  readonly enrolmentRef: string;
  readonly nodeId: string;
  readonly instanceId: string;
  readonly instancePublicKey: string;
  readonly bindNonce: string;
}

export interface PreparedCatalogueRecord {
  readonly record: CatalogueSnapshotPart | CatalogueSnapshotEnd | CatalogueDelta;
  readonly encodedBytes: number;
  readonly nextCursor: unknown;
}

export interface TrunkContractProvider {
  readonly wet2TextHash?: string;
  readonly maxCatalogueRecordBytes: number;
  readonly maxSignallingRecordBytes?: number;
  readonly maxTermOutRawBytes?: number;
  readonly maxRecordBytes?: number;
  encodeFrame(record: TrunkRecord | Record<string, unknown>): Uint8Array;
  decodeFrame(
    frame: Uint8Array | string,
  ):
    | { readonly ok: true; readonly record: TrunkRecord; readonly encodedBodyBytes: number }
    | { readonly ok: false; readonly code: string };
  canonicalAuthBytes(payload: TrunkAuthPayload): Uint8Array;
  canonicalInstanceBindBytes(payload: TrunkInstanceBindPayload): Uint8Array;
  canonicalStateRecordBytes(record: unknown): Uint8Array;
  measureJcsBytes(value: unknown): number;
  planCatalogueSnapshot(request: {
    readonly nodeId: string;
    readonly snapId: string;
    readonly rows: readonly CatalogueSessionRow[];
    readonly truncatedRows: number;
  }): { readonly partCount: number; readonly totalEncodedBytes: number };
  prepareNextCatalogueRecord(
    request:
      | {
          readonly mode: 'snapshot';
          readonly nodeId: string;
          readonly snapId: string;
          readonly rows: readonly CatalogueSessionRow[];
          readonly truncatedRows: number;
          readonly cursor: unknown;
          readonly nextCatSeq: number;
          readonly nextSeq: number;
        }
      | {
          readonly mode: 'delta';
          readonly nodeId: string;
          readonly removes: readonly string[];
          readonly upserts: readonly CatalogueSessionRow[];
          readonly cursor: unknown;
          readonly nextCatSeq: number;
          readonly nextSeq: number;
        },
  ): PreparedCatalogueRecord | null;
}
