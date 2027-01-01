/**
 * RULING H2A-RA §1 (adopt 1a): the static v1 trunk contract, in production.
 *
 * Enrollment (`keyring.ts`, tier config) provisions static CREDENTIALS and
 * tier PARAMETERS — `nodeIdentity`, `enrolmentRef`, `endpoint`, `mesh`,
 * `tenant`. It never ships an executable wire codec: a workstation that
 * downloaded its framing rules from the thing it talks to would be signing a
 * payload the site could redefine. So the codec is code, it lives here, and
 * both the production runner and the tests use this one implementation.
 *
 * Before this module `TrunkContractProvider` (trunk-client.ts:206) had no
 * producer anywhere under the package sources; the only implementation was
 * the ra3a fixture's `createSimulatedTrunkContractProvider`
 * (`test/helpers/remote-trunk-peer.js`). A fixture that is also the sole
 * reference implementation is a test that cannot disagree with itself, which
 * is exactly the drift the ruling closes.
 *
 * What is frozen here, and why it is not configurable:
 *
 * - FRAMING: a 4-byte big-endian length prefix over canonical RFC 8785 JCS
 *   UTF-8 JSON. One record per frame, in both directions.
 * - BOUNDS: `TRUNK_RECORD_MAX_BYTES` for any record; the smaller catalogue
 *   bound for catalogue records; `TRUNK_TERMINAL_TEXT_MAX_BYTES` on the RAW
 *   bytes a `term.out` carries. A record over its bound is refused at encode
 *   AND at decode, so neither side can be the only one enforcing it.
 * - AUTH: the exact §4 field list, in canonical order. A field the broker does
 *   not sign is not part of the signed bytes; adding one here would make the
 *   workstation sign a payload the broker never saw.
 * - r4 VALIDATION: `ready`, `authority.renew`, `kill` and `bye` are validated
 *   by `isTrunkRecord`, which requires the authority block on `ready` and
 *   `authority.renew`. There is NO permissive fallback: a `ready` missing a
 *   generation, a deadline, or the bind nonce is refused at framing rather than
 *   half-read and defaulted later.
 * - SNAPSHOT: `state.begin` / `state.end` paging that projects only the
 *   authorized RA-1 rows, bounded by rows-per-part and by encoded bytes.
 */

import { normalizeWireWorkspaceId } from "../../../../catalogue-privacy/index.js";
import { placementKeys, screenedCatalogueRow } from "../../../../conversation/wire-screen.js";
import {
  CATALOGUE_DELTA_MAX_ENTRIES,
  CATALOGUE_PART_MAX_ROWS,
  TRUNK_PROTOCOL_VERSION,
  TRUNK_RECORD_MAX_BYTES,
  TRUNK_TERMINAL_TEXT_MAX_BYTES,
  canonicalTrunkJson,
  isTrunkRecord
} from "./types.js";
import { CLAUDE_FRAME_BYTES, isClaudeFrame } from "../../../../../trunk/claude-change.js";
import { PHONE_MAX_BYTES } from "../../../../../trunk/phone.js";
import type {
  CatalogueDelta,
  CatalogueSessionRow,
  CatalogueSnapshotEnd,
  CatalogueSnapshotPart,
  TrunkAuthPayload,
  TrunkRecord
} from "./types.js";
import type {
  PreparedCatalogueRecord,
  TrunkContractProvider,
  TrunkInstanceBindPayload
} from "./trunk-client.js";

/** Catalogue records share one bound, well under the general record bound. */
export const STATIC_CONTRACT_CATALOGUE_RECORD_MAX_BYTES = 8192 as const;
/** Signalling records (hello, ready, term.*, …) share the same practical bound. */
export const STATIC_CONTRACT_SIGNALLING_RECORD_MAX_BYTES = 8192 as const;

export interface StaticTrunkContractProviderOptions {
  /** Overrides exist for the BOUNDS tests only; production passes nothing. */
  readonly maxRecordBytes?: number;
  readonly maxCatalogueRecordBytes?: number;
  readonly maxSignallingRecordBytes?: number;
  readonly maxTermOutRawBytes?: number;
  readonly partMaxRows?: number;
}

type WireRow = Readonly<Record<string, unknown>>;

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isCanonical(value: unknown, text: string): boolean {
  try { return canonicalTrunkJson(value) === text; } catch { return false; }
}

/**
 * The envelope, checked here and not left to `isTrunkRecord`: `isTrunkRecord`
 * is exhaustive about PAYLOAD shapes and deliberately lenient about `s` (some
 * callers stamp it late), while the wire requires a positive safe integer.
 */
function envelopeRefusal(record: Record<string, unknown>): string | null {
  if (record["v"] !== TRUNK_PROTOCOL_VERSION) return "invalid-envelope";
  if (typeof record["t"] !== "string" || record["t"].length === 0) return "invalid-envelope";
  const ch = record["ch"];
  if (typeof ch !== "number" || !Number.isSafeInteger(ch) || ch < 0) return "invalid-envelope";
  const s = record["s"];
  if (typeof s !== "number" || !Number.isSafeInteger(s) || s < 1) return "invalid-envelope";
  return null;
}

/**
 * Build the production `TrunkContractProvider`.
 *
 * The returned object is stateless: every call re-derives its bytes from the
 * value it is handed, so two runners in one process share nothing and a test
 * cannot pass by mutating a provider another test also holds.
 */
export function createStaticTrunkContractProvider(
  options: StaticTrunkContractProviderOptions = {}
): TrunkContractProvider {
  const maxRecordBytes = options.maxRecordBytes ?? TRUNK_RECORD_MAX_BYTES;
  const maxCatalogueRecordBytes =
    options.maxCatalogueRecordBytes ?? STATIC_CONTRACT_CATALOGUE_RECORD_MAX_BYTES;
  const maxSignallingRecordBytes =
    options.maxSignallingRecordBytes ?? STATIC_CONTRACT_SIGNALLING_RECORD_MAX_BYTES;
  const maxTermOutRawBytes = options.maxTermOutRawBytes ?? TRUNK_TERMINAL_TEXT_MAX_BYTES;
  const partMaxRows = options.partMaxRows ?? CATALOGUE_PART_MAX_ROWS;
  // `fatal: true`: invalid UTF-8 is a refused frame, never a mojibake record.
  const decoder = new TextDecoder("utf-8", { fatal: true });

  function measureJcsBytes(value: unknown): number {
    return Buffer.byteLength(canonicalTrunkJson(value), "utf8");
  }

  /** The per-kind bound, applied to the ENCODED body length. */
  function limitRefusal(record: Record<string, unknown>, bodyByteLength: number): string | null {
    if (bodyByteLength < 1 || bodyByteLength > maxRecordBytes) {
      return "record-size-out-of-bounds";
    }
    const t = record["t"];
    // The monolithic `cat.snapshot` was replaced by `cat.snapshot.part` /
    // `cat.snapshot.end`. It is not "an old record we tolerate": publishing one
    // would mean the whole catalogue in a single frame, past every part bound.
    if (t === "cat.snapshot") return "legacy-monolithic-snapshot";
    if (t === "term.out") {
      if (typeof record["dataB64"] !== "string") return "invalid-term-out";
      const rawBytes = Buffer.from(record["dataB64"], "base64").byteLength;
      if (rawBytes > maxTermOutRawBytes) return "term-out-too-large";
      return null;
    }
    if (t === "cat.snapshot.part" || t === "cat.snapshot.end" || t === "cat.delta") {
      if (bodyByteLength > maxCatalogueRecordBytes) return "catalogue-record-too-large";
      return null;
    }
    if (bodyByteLength > maxSignallingRecordBytes) return "signalling-record-too-large";
    return null;
  }

  function encodeFrame(record: TrunkRecord | Record<string, unknown>): Uint8Array {
    if (record.t === "x-sx-claude" && !isClaudeFrame(record, "station-to-site")) {
      throw new Error("encodeFrame rejected: invalid-claude-frame");
    }
    const body = Buffer.from(canonicalTrunkJson(record), "utf8");
    const refused = limitRefusal(record as Record<string, unknown>, body.byteLength);
    if (refused !== null) throw new Error(`encodeFrame rejected: ${refused}`);
    const frame = Buffer.allocUnsafe(4 + body.byteLength);
    frame.writeUInt32BE(body.byteLength, 0);
    body.copy(frame, 4);
    return frame;
  }

  function decodeFrame(
    frame: Uint8Array | string
  ):
    | { readonly ok: true; readonly record: TrunkRecord; readonly encodedBodyBytes: number }
    | { readonly ok: false; readonly code: string; readonly discardedSequence?: number } {
    if (!(frame instanceof Uint8Array)) return { ok: false, code: "text-frame-not-allowed" };
    if (frame.byteLength < 4) return { ok: false, code: "truncated-frame" };
    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    const declaredLen = view.getUint32(0, false);
    if (declaredLen < 1 || declaredLen > maxRecordBytes) {
      return { ok: false, code: "invalid-frame-length" };
    }
    const available = frame.byteLength - 4;
    if (declaredLen !== available) {
      return {
        ok: false,
        code: declaredLen > available ? "truncated-frame" : "multiple-records-in-frame"
      };
    }
    let parsed: unknown;
    let text: string;
    try {
      text = decoder.decode(frame.subarray(4));
      parsed = JSON.parse(text);
    } catch (err) {
      return {
        ok: false,
        code: (err as Error).name === "TypeError" ? "invalid-utf8" : "invalid-json"
      };
    }
    if (!isObject(parsed)) return { ok: false, code: "invalid-record-object" };
    if (parsed.t === "x-sx-claude" && (declaredLen > CLAUDE_FRAME_BYTES ||
        !isClaudeFrame(parsed, "site-to-station") || canonicalTrunkJson(parsed) !== text ||
        frame[4] !== 123)) {
      return { ok: false, code: "invalid-claude-frame",
        ...(Number.isSafeInteger(parsed.s) && { discardedSequence: parsed.s as number }) };
    }
    // Two readings of one order are never possible: another spelling or an oversize record is ignored alone.
    if (parsed.t === "x-phone" && (declaredLen > PHONE_MAX_BYTES || !(frame[4] === 123 && isCanonical(parsed, text)))) {
      return { ok: false, code: "invalid-phone-record", ...(Number.isSafeInteger(parsed.s) && { discardedSequence: parsed.s as number }) };
    }
    // SIZE BEFORE SCHEMA. A record over its bound is refused for being too
    // large, never for the shape it happens to have: the bound is what stops a
    // peer from making this process parse an arbitrarily big object, so it must
    // not depend on that object being well-formed.
    const refused = limitRefusal(parsed, declaredLen);
    if (refused !== null) return { ok: false, code: refused };
    const envelope = envelopeRefusal(parsed);
    if (envelope !== null) return { ok: false, code: envelope };
    // This flat record has exactly six members. No allowed name or value
    // contains a colon, so any extra separator reveals a duplicate name
    // lost by JSON.parse, even when the name used a Unicode escape.
    if (parsed.t === "link.state" && text.split(":").length !== 7) {
      return { ok: false, code: "invalid-record" };
    }
    // r4 §4/§9: the strict validator is the last word on the payload. No
    // `as TrunkRecord` shortcut: a refused shape is a refused frame.
    if (!isTrunkRecord(parsed)) return { ok: false, code: "invalid-record" };
    return { ok: true, record: parsed, encodedBodyBytes: declaredLen };
  }

  /**
   * BRIEF §4, frozen: nonce, mesh, endpoint, tenant, server time, node
   * identity, enrolment reference, protocol versions, client time. The object
   * is built field by field rather than spread from the payload so an extra
   * property a caller passes can never enter the signed bytes.
   */
  function canonicalAuthBytes(payload: TrunkAuthPayload): Uint8Array {
    const signed = {
      nonce: payload.nonce,
      meshId: payload.meshId,
      endpoint: payload.endpoint,
      tenantId: payload.tenantId,
      serverTime: payload.serverTime,
      nodeId: payload.nodeId,
      enrolmentRef: payload.enrolmentRef,
      protocolVersions: payload.protocolVersions,
      clientTime: payload.clientTime
    };
    return Buffer.from(canonicalTrunkJson(signed), "utf8");
  }

  function canonicalInstanceBindBytes(payload: TrunkInstanceBindPayload): Uint8Array {
    const signed = {
      meshId: payload.meshId,
      endpoint: payload.endpoint,
      tenantId: payload.tenantId,
      enrolmentRef: payload.enrolmentRef,
      nodeId: payload.nodeId,
      instanceId: payload.instanceId,
      instancePublicKey: payload.instancePublicKey,
      bindNonce: payload.bindNonce
    };
    return Buffer.from(canonicalTrunkJson(signed), "utf8");
  }

  /**
   * The `state.end` image hash is defined over each state record's canonical
   * bytes, so the producer and the verifier must derive them identically.
   */
  function canonicalStateRecordBytes(record: unknown): Uint8Array {
    return Buffer.from(canonicalTrunkJson(record), "utf8");
  }

  /**
   * BRIEF §5: catalogue rows are projected, never forwarded. A row is published
   * only with the fields the broker needs to address the session; the RA-1
   * identity (`sid`) and its RFC-required companions survive, and anything the
   * workstation keeps for itself does not.
   */
  function toWireRow(row: CatalogueSessionRow): WireRow {
    const source = row as unknown as Record<string, unknown>;
    const out: Record<string, unknown> = { sid: source["sid"] ?? source["sessionId"] };
    if (source["instanceId"] !== undefined) out["instanceId"] = source["instanceId"];
    if (source["instanceStatus"] !== undefined) out["instanceStatus"] = source["instanceStatus"];
    if (source["host"] !== undefined) out["cliHost"] = source["host"];
    if (source["name"] !== undefined) out["name"] = source["name"];
    if (source["workspaceLabel"] !== undefined) out["workspaceLabel"] = source["workspaceLabel"];
    if (source["startedAt"] !== undefined) out["startedAt"] = source["startedAt"];
    const heartbeat = source["lastHeartbeat"] ?? source["heartbeatAt"];
    if (heartbeat !== undefined) out["lastHeartbeat"] = heartbeat;
    if (source["workStatus"] !== undefined) out["workStatus"] = source["workStatus"];
    if (source["hostKind"] !== undefined) out["terminalHost"] = source["hostKind"];
    out["operable"] = Boolean(source["operable"]);
    if (source["excluded"] === true) out["excluded"] = true;
    if (source["generation"] !== undefined) out["generation"] = source["generation"];
    if (source["incarnation"] !== undefined) out["incarnation"] = source["incarnation"];
    if (source["shareRevision"] !== undefined) out["shareRevision"] = source["shareRevision"];
    const workspaceId = normalizeWireWorkspaceId(
      typeof source["workspaceId"] === "string" ? source["workspaceId"] : undefined
    );
    if (workspaceId !== undefined) out["workspaceId"] = workspaceId;
    for (const key of placementKeys) if (source[key] !== undefined) out[key] = source[key];
    return screenedCatalogueRow(out);
  }

  function compareWireSid(a: WireRow, b: WireRow): number {
    const sa = String(a["sid"] ?? "");
    const sb = String(b["sid"] ?? "");
    return sa < sb ? -1 : sa > sb ? 1 : 0;
  }

  // The broker rejects any snapshot whose rows do not strictly ascend
  // (`read-model.ts:143`): a duplicate sid must fail closed here, not be
  // sorted into a snapshot the broker then discards whole.
  function assertUniqueWireSid(rows: readonly WireRow[]): void {
    const seen = new Set<string>();
    for (const row of rows) {
      const sid = String(row["sid"] ?? "");
      if (seen.has(sid)) throw new Error(`duplicate-sid: ${sid}`);
      seen.add(sid);
    }
  }

  /** Greedy paging: fill a part until the next row would overflow the bound. */
  function buildSnapshotPages(rows: readonly WireRow[], nodeId: string, snapId: string): WireRow[][] {
    const pages: WireRow[][] = [];
    let offset = 0;
    while (offset < rows.length) {
      const batch: WireRow[] = [];
      while (offset < rows.length && batch.length < partMaxRows) {
        const candidate = {
          v: TRUNK_PROTOCOL_VERSION,
          t: "cat.snapshot.part",
          ch: 1,
          s: 1,
          catSeq: 1,
          nodeId,
          snapId,
          part: pages.length,
          rows: [...batch, rows[offset]!]
        };
        if (batch.length > 0 && measureJcsBytes(candidate) > maxCatalogueRecordBytes) break;
        batch.push(rows[offset]!);
        offset += 1;
      }
      pages.push(batch);
    }
    return pages;
  }

  function planCatalogueSnapshot(request: {
    readonly nodeId: string;
    readonly snapId: string;
    readonly rows: readonly CatalogueSessionRow[];
    readonly truncatedRows: number;
  }): { readonly partCount: number; readonly totalEncodedBytes: number } {
    const wireRows = request.rows.map(toWireRow);
    assertUniqueWireSid(wireRows);
    wireRows.sort(compareWireSid);
    const pages = buildSnapshotPages(wireRows, request.nodeId, request.snapId);
    let totalEncodedBytes = 0;
    for (let i = 0; i < pages.length; i += 1) {
      totalEncodedBytes += measureJcsBytes({
        v: TRUNK_PROTOCOL_VERSION,
        t: "cat.snapshot.part",
        ch: 1,
        s: i + 1,
        catSeq: i + 1,
        nodeId: request.nodeId,
        snapId: request.snapId,
        part: i,
        rows: pages[i]!
      });
    }
    totalEncodedBytes += measureJcsBytes({
      v: TRUNK_PROTOCOL_VERSION,
      t: "cat.snapshot.end",
      ch: 1,
      s: pages.length + 1,
      catSeq: pages.length + 1,
      nodeId: request.nodeId,
      snapId: request.snapId,
      partCount: pages.length,
      totalRows: pages.length === 0 ? 0 : request.rows.length,
      truncatedRows: request.truncatedRows
    });
    return { partCount: pages.length, totalEncodedBytes };
  }

  function prepareNextCatalogueRecord(
    request: Parameters<TrunkContractProvider["prepareNextCatalogueRecord"]>[0]
  ): PreparedCatalogueRecord | null {
    type Cursor = {
      phase?: string;
      partIndex?: number;
      wireRows?: readonly WireRow[];
      pages?: WireRow[][];
      removesLeft?: readonly string[];
      upsertsLeft?: readonly WireRow[];
    };
    const { nodeId, nextCatSeq, nextSeq } = request;

    if (request.mode === "snapshot") {
      const cursor = (request.cursor ?? null) as Cursor | null;
      if (cursor?.phase === "done") return null;
      let wireRows = [...(cursor?.wireRows ?? request.rows.map(toWireRow))];
      if (cursor?.pages === undefined) {
        assertUniqueWireSid(wireRows);
        wireRows.sort(compareWireSid);
      }
      let pages = cursor?.pages ?? buildSnapshotPages(wireRows, nodeId, request.snapId);
      const partIndex = cursor?.partIndex ?? 0;
      if (request.excludeSids !== undefined && request.excludeSids.length > 0) {
        // Parts already sent keep their rows (they cannot be recalled);
        // the parts still to send drop excluded rows, and the end then
        // completes the snapshot the site actually staged. A shortened
        // capped list reports complete, as the site refuses a truncated
        // end whose rows no longer fill the cap.
        const excluded = new Set(request.excludeSids);
        const sentRows = pages.slice(0, partIndex).flat();
        const unsentRows = pages.slice(partIndex).flat();
        const remainingRows = unsentRows.filter(row => !excluded.has(String(row["sid"] ?? "")));
        pages = [...pages.slice(0, partIndex), ...buildSnapshotPages(remainingRows, nodeId, request.snapId)];
        wireRows = [...sentRows, ...remainingRows];
      }
      const endTruncatedRows = wireRows.length < request.rows.length ? 0 : request.truncatedRows;

      const record: CatalogueSnapshotPart | CatalogueSnapshotEnd =
        partIndex < pages.length
          ? {
              v: TRUNK_PROTOCOL_VERSION,
              t: "cat.snapshot.part",
              ch: 1,
              s: nextSeq,
              catSeq: nextCatSeq,
              nodeId,
              snapId: request.snapId,
              part: partIndex,
              rows: pages[partIndex]!
            }
          : {
              v: TRUNK_PROTOCOL_VERSION,
              t: "cat.snapshot.end",
              ch: 1,
              s: nextSeq,
              catSeq: nextCatSeq,
              nodeId,
              snapId: request.snapId,
              partCount: pages.length,
              totalRows: wireRows.length,
              truncatedRows: endTruncatedRows
            };
      const encodedBytes = measureJcsBytes(record);
      if (encodedBytes > maxCatalogueRecordBytes) {
        throw new Error(`catalogue-record-too-large: ${encodedBytes}`);
      }
      return {
        record,
        encodedBytes,
        nextCursor:
          partIndex < pages.length
            ? {
                phase: partIndex + 1 < pages.length ? "part" : "end",
                partIndex: partIndex + 1,
                wireRows,
                pages
              }
            : null
      };
    }

    // mode === "delta": removes BEFORE upserts (a remove and an upsert of the
    // same sid in one record would otherwise be order-dependent), at most
    // CATALOGUE_DELTA_MAX_ENTRIES entries and the catalogue bound per record.
    const cursor = (request.cursor ?? null) as Cursor | null;
    const removesLeft = cursor ? [...(cursor.removesLeft ?? [])] : [...request.removes];
    let upsertsLeft = cursor
      ? [...(cursor.upsertsLeft ?? [])]
      : request.upserts.map(toWireRow).sort(compareWireSid);
    if (request.excludeSids !== undefined && request.excludeSids.length > 0) {
      const excluded = new Set(request.excludeSids);
      upsertsLeft = upsertsLeft.filter(row => !excluded.has(String(row["sid"] ?? "")));
    }
    if (removesLeft.length === 0 && upsertsLeft.length === 0) return null;

    const chosenRemoves: string[] = [];
    const chosenUpserts: WireRow[] = [];
    const candidate = (
      removes: readonly string[],
      upserts: readonly WireRow[]
    ): CatalogueDelta => ({
      v: TRUNK_PROTOCOL_VERSION,
      t: "cat.delta",
      ch: 1,
      s: nextSeq,
      catSeq: nextCatSeq,
      nodeId,
      upserts,
      removes
    });

    while (
      removesLeft.length > 0 &&
      chosenRemoves.length + chosenUpserts.length < CATALOGUE_DELTA_MAX_ENTRIES
    ) {
      const next = removesLeft[0]!;
      if (measureJcsBytes(candidate([...chosenRemoves, next], chosenUpserts)) > maxCatalogueRecordBytes) {
        break;
      }
      chosenRemoves.push(removesLeft.shift()!);
    }
    if (removesLeft.length === 0) {
      while (
        upsertsLeft.length > 0 &&
        chosenRemoves.length + chosenUpserts.length < CATALOGUE_DELTA_MAX_ENTRIES
      ) {
        const next = upsertsLeft[0]!;
        // A delta must carry at least one entry: the first is always taken,
        // and `encodeFrame` refuses it if it alone is over the bound.
        if (
          (chosenRemoves.length === 0 && chosenUpserts.length === 0) ||
          measureJcsBytes(candidate(chosenRemoves, [...chosenUpserts, next])) <= maxCatalogueRecordBytes
        ) {
          chosenUpserts.push(upsertsLeft.shift()!);
          continue;
        }
        break;
      }
    }
    const record = candidate(chosenRemoves, chosenUpserts);
    const encodedBytes = measureJcsBytes(record);
    if (encodedBytes > maxCatalogueRecordBytes) {
      throw new Error(`catalogue-record-too-large: ${encodedBytes}`);
    }
    const hasMore = removesLeft.length > 0 || upsertsLeft.length > 0;
    return {
      record,
      encodedBytes,
      nextCursor: hasMore ? { removesLeft, upsertsLeft } : null
    };
  }

  return {
    maxCatalogueRecordBytes,
    maxSignallingRecordBytes,
    maxTermOutRawBytes,
    maxRecordBytes,
    encodeFrame,
    decodeFrame,
    canonicalAuthBytes,
    canonicalInstanceBindBytes,
    canonicalStateRecordBytes,
    measureJcsBytes,
    planCatalogueSnapshot,
    prepareNextCatalogueRecord
  } as TrunkContractProvider;
}
