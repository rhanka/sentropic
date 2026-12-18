// Row 26 (SJ-7c, SJ §2.6): the session binding at the hop. One builder of
// SessionContextBindingV1 serves both transports, the memory tool call and the
// journal call. cluster-mesh builds it at each call from what it verifies on
// that call: never from the journal (SJ:246), never from a tool argument, and
// never from what a model or a request body says.
import type { SessionContextBindingV1 } from '@sentropic/mcp-platform/memory';
import {
  H2A_MANDATE_HEADER, H2A_MANDATE_META_KEY, readH2AMandateCarrier, verifyH2AMandateCarrier,
  type H2AMandateTrustRootPort, type H2AMandateVerification,
} from '../runtime/h2a-mandate-verifier.js';

/** Canonical JSON-RPC carrier key of the session ref, beside the mandate key (SJ:252). */
export const H2A_SESSION_META_KEY = 'sentropic.h2a.session';
/** The one right that gives a mandated caller its role and digest (S6A:394). */
export const MEMORY_CONTEXT_ASSEMBLE_RIGHT = 'memory:context:assemble';
/** The right every session event and every captured turn needs on its workspace. */
export const MEMORY_CAPTURE_RIGHT = 'memory:capture';

/** Structurally identical to h2a `SessionCallerRefV1` (SJ §12 block E), written by h2a
 * (row 54) and read here as JSON it validates: property names as written, the two
 * fields only. A lookup key, trusted for nothing else (SJ:261). */
export interface SessionCallerRefV1 {
  readonly sessionPseudoId: string;
  readonly derivedWorktreeId: string;
}

/** The verified memory identity of the caller: the token's tenant and workspace,
 * resolved from authoritative membership (PLAT:37-48). Absent: no binding (D18, S6A:221). */
export interface SessionMemoryIdentityV1 {
  readonly tenantId: string;
  readonly workspaceId: string;
}

/** Reader facts verified from a launch receipt (SJ-7f, row 51). No receipt: closed defaults. */
export interface SessionReaderFactsV1 {
  readonly readerModelRef?: string;
  readonly readerIsLocal: boolean;
  readonly readerContentAuthorized: boolean;
  readonly contentPolicyDigest?: SessionContextBindingV1['content_policy_digest'];
}

/** Where the call arrived. The memory tool call (stdio or HTTP MCP) carries the session
 * ref in `params._meta` (SJ:252); the journal call carries the same two values as
 * envelope members (S1:330, S1:333). `toolArguments` is the whole tool input: the
 * builder never reads it — a model cannot set a carrier (SJ:246). */
export type SessionBindingCallV1 =
  | { readonly transport: 'mcp'; readonly meta: unknown; readonly toolArguments: unknown }
  | { readonly transport: 'journal'; readonly envelope: unknown };

/** The state of the row 20 mandate verification for this call (t3, SJ:669). `absent`:
 * the transport confirmed that no mandate carrier rode the call. `verified` or
 * `refused`: the row 20 verifier ran. `unverified`: nobody ran it. A mandate that
 * fails a check, and a carrier nobody verified, are both not absent: only a
 * confirmed absence permits the unassigned binding of D16. */
export type SessionMandateVerificationV1 =
  | { readonly state: 'absent' }
  | { readonly state: 'unverified' }
  | { readonly state: 'refused'; readonly verification: H2AMandateVerification }
  | { readonly state: 'verified'; readonly verification: H2AMandateVerification };

/** The HTTP mandate carrier as the transport reads it (N2): presence is kept
 * apart from the decoded value. `{ present: true }` with no `value` is a
 * header the transport could not decode — a present carrier that fails
 * closed, never a confirmed absence. */
export type SessionMandateHeaderV1 =
  | { readonly present: false }
  | { readonly present: true; readonly value?: string };

/** Read the HTTP mandate header (`H2A_MANDATE_HEADER`) from the transport's
 * raw headers: a web `Headers` instance or a header record. HTTP header names
 * are case-insensitive, and no SDK is trusted to have normalized a record's
 * keys (R3-2): both representations are matched by name, modulo case, over
 * their own keys — the transport boundary enforces the normalization itself.
 * A string value — the `Headers` spelling of repeated values included, which
 * never decodes as base64url — is the decoded carrier; any other present
 * representation, an SDK array of repeated values for instance, keeps the
 * header present with no value, and the state computation refuses it. Two
 * differently-cased keys naming the header are conflicting representations of
 * one header: present with no value, refused downstream, never an absence. A
 * key holding `undefined` is not a representation of the header, in a record
 * of one key or several (R4-3): it is ignored before presence and before
 * conflict, so a spread of optional defaults never poisons the real header
 * and never manufactures a presence. A headers container that is not an
 * object at all, and a record without the header, carry no named header:
 * absence. */
export function readSessionMandateHeader(headers: unknown): SessionMandateHeaderV1 {
  if (headers instanceof Headers) {
    const joined = headers.get(H2A_MANDATE_HEADER);
    return joined === null ? { present: false } : { present: true, value: joined };
  }
  if (typeof headers !== 'object' || headers === null || Array.isArray(headers)) return { present: false };
  const wanted = H2A_MANDATE_HEADER.toLowerCase();
  let value: unknown;
  let found = false;
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== wanted) continue;
    // An own undefined value is not a representation of the header (R4-3):
    // ignored before presence and before conflict, consistently for one key
    // and several — a spread of optional defaults never poisons the real
    // header and never manufactures a presence out of nothing.
    if ((headers as Record<string, unknown>)[key] === undefined) continue;
    // A second spelling of the same header: a conflicting representation,
    // present with no value — the state computation refuses it.
    if (found) return { present: true };
    found = true;
    value = (headers as Record<string, unknown>)[key];
  }
  if (!found) return { present: false };
  return typeof value === 'string' ? { present: true, value } : { present: true };
}

export interface SessionBindingInputV1 {
  readonly call: SessionBindingCallV1;
  /** Verified memory identity of the caller. Absent: no binding. */
  readonly identity?: SessionMemoryIdentityV1;
  /** The explicit row 20 verification state of the mandate carrier: never omitted.
   * A confirmed absence gives the unassigned binding of D16; a verified mandate
   * gives `role_ref` and `mandate_digest` only with `memory:context:assemble`;
   * everything else gives no binding. */
  readonly mandateVerification: SessionMandateVerificationV1;
  /** Verified reader facts. Absent: the reader is external and not authorized (SJ:262). */
  readonly readerFacts?: SessionReaderFactsV1;
  /** Workspace journal state (§2.4). Never a gate on this build: with the journal off a
   * binding still exists, and the answer, not the binding, says journal_off (SJ:246). */
  readonly journalEnabled?: boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

/** The session carrier on the memory tool call: a closed record with exactly the two
 * fields of `SessionCallerRefV1` (SJ:874). Anything else fails closed: no carrier.
 * The carrier arrives as a parsed JSON value, and canonicality is a property of
 * bytes, never of a parsed object: the JCS form pins the shared V-session vector
 * and the canonical serialization of the binding, and this reader therefore
 * validates the two members and their types, not the wire byte order. */
export function readSessionCallerFromMcpMeta(meta: unknown): SessionCallerRefV1 | undefined {
  if (!isRecord(meta)) return undefined;
  const carrier = meta[H2A_SESSION_META_KEY];
  if (!isRecord(carrier) || Object.keys(carrier).length !== 2 ||
    !Object.keys(carrier).every((key) => key === 'sessionPseudoId' || key === 'derivedWorktreeId') ||
    !isNonEmptyString(carrier.sessionPseudoId) || !isNonEmptyString(carrier.derivedWorktreeId)) {
    return undefined;
  }
  return { sessionPseudoId: carrier.sessionPseudoId, derivedWorktreeId: carrier.derivedWorktreeId };
}

/** The same two values on the journal call: envelope members, property names as written
 * (S1:330, S1:333). The envelope stays engram's contract: only the two members are read,
 * and the other members of the enclosing envelope are none of this reader's business.
 * The journal HTTP integration gate (B1, t7): the one production caller of the
 * `journal` call shape is the engram journal HTTP handler, which lands with the
 * engram journal API row (S1:330, S1:333). It does not exist at this base, nothing
 * may wire a journal binding before it lands, and t7 in the spec holds the case
 * open until that row routes the handler through this builder. Until then this
 * gate, not the builder, accounts for the journal envelope producer/consumer
 * verification: the producer's carrier bytes are pinned by the shared V-session
 * vector (t5, written by h2a row 54), the consumer's wiring is that row's to
 * build, and this package verifies the journal shape only at the builder level
 * (t5, t6) — no numbered issue for that row exists at this base, so the gate is
 * this contract plus the t7 todo. */
export function readSessionCallerFromJournalEnvelope(envelope: unknown): SessionCallerRefV1 | undefined {
  if (!isRecord(envelope) || !isNonEmptyString(envelope.sessionPseudoId) ||
    !isNonEmptyString(envelope.derivedWorktreeId)) {
    return undefined;
  }
  return { sessionPseudoId: envelope.sessionPseudoId, derivedWorktreeId: envelope.derivedWorktreeId };
}

/** The verification state of the mandate carrier on the memory tool call, read where the
 * call arrives: the `_meta` carrier (H2A_MANDATE_META_KEY) or the HTTP header
 * (H2A_MANDATE_HEADER) as `readSessionMandateHeader` read it, verified by the row 20
 * verifier against the trust root. No carrier at all is the confirmed absence. The
 * classification of a carrier precedes its verification (R3-3): a header present in
 * a representation the transport cannot decode, and a carrier whose structural read
 * fails — a value that is not the base64url of JCS bytes, or a header that differs
 * from `_meta` — are `refused` before and independently of trust-root availability.
 * Only a structurally valid carrier the trust root never saw is `unverified`, and
 * one the row 20 verifier ran on is `verified` or `refused` by what it found. */
export async function mcpMandateVerificationState(input: {
  readonly meta?: unknown;
  readonly header?: SessionMandateHeaderV1;
  readonly trustRoot?: H2AMandateTrustRootPort;
  readonly now: string;
}): Promise<SessionMandateVerificationV1> {
  const carrier = isRecord(input.meta) ? input.meta[H2A_MANDATE_META_KEY] : undefined;
  const header = input.header?.present === true ? input.header : undefined;
  if (carrier === undefined && header === undefined) return { state: 'absent' };
  // A present header the transport could not decode (N2): no verification of
  // it can pass, and the classification precedes everything downstream (R3-3)
  // — the same header is refused on every configuration, trust root or not.
  if (header !== undefined && header.value === undefined) {
    return {
      state: 'refused',
      verification: { ok: false, code: 'INVALID_CARRIER', reason: 'the mandate header is present in a representation the transport cannot decode' },
    };
  }
  try {
    // The structural read is classification, never verification (R3-3): a
    // carrier whose bytes no verification could pass is refused before the
    // trust-root check, and only a carrier this read admits can be unverified.
    const read = readH2AMandateCarrier({
      ...(carrier === undefined ? {} : { meta: carrier }),
      ...(header?.value === undefined ? {} : { header: header.value }),
    });
    if (!read.ok) return { state: 'refused', verification: read };
    if (input.trustRoot === undefined) return { state: 'unverified' };
    const verification = await verifyH2AMandateCarrier(read.carrier, input.trustRoot, { now: input.now });
    return verification.ok ? { state: 'verified', verification } : { state: 'refused', verification };
  } catch {
    return { state: 'unverified' };
  }
}

/** Build the binding from verified facts, on both transports. No carrier, no memory
 * identity, or a mandate that is not a verified `memory:context:assemble` one:
 * no binding. A confirmed absent mandate is the unassigned case of D16: a binding
 * with neither `role_ref` nor `mandate_digest` (S6A:397). An absent value is an
 * omitted property, never `null` (SJ §12). The journal state is never read:
 * `journalEnabled` documents what the hop knows and gates nothing. */
export function buildSessionContextBinding(input: SessionBindingInputV1): SessionContextBindingV1 | undefined {
  const carrier = input.call.transport === 'mcp'
    ? readSessionCallerFromMcpMeta(input.call.meta)
    : readSessionCallerFromJournalEnvelope(input.call.envelope);
  const identity = input.identity;
  if (carrier === undefined || identity === undefined ||
    !isNonEmptyString(identity.tenantId) || !isNonEmptyString(identity.workspaceId)) {
    return undefined;
  }
  // Only a confirmed absence is an absent mandate (t3): a refused or unverified
  // carrier, or a state nobody established, gives no binding — an omitted state is
  // never one. A verified mandate without the right gives no binding either.
  const mandate = input.mandateVerification;
  let assigned: {
    readonly role: NonNullable<SessionContextBindingV1['role_ref']>;
    readonly digest: NonNullable<SessionContextBindingV1['mandate_digest']>;
  } | undefined;
  if (mandate?.state === 'verified') {
    if (!mandate.verification.ok || !mandate.verification.mandate.rights.includes(MEMORY_CONTEXT_ASSEMBLE_RIGHT)) return undefined;
    // Only the caller's own mandate grants here (N3): its scope names the
    // workspace the caller's verified membership resolved to, and a mandate
    // scoped anywhere else grants neither role nor digest in this workspace.
    if (mandate.verification.mandate.scope !== identity.workspaceId) return undefined;
    assigned = { role: mandate.verification.mandate.role, digest: mandate.verification.mandate.envelopeDigest };
  } else if (mandate?.state !== 'absent') {
    return undefined;
  }
  const reader = input.readerFacts;
  return {
    tenant_id: identity.tenantId,
    workspace_id: identity.workspaceId,
    derived_worktree_id: carrier.derivedWorktreeId,
    session_pseudo_id: carrier.sessionPseudoId,
    ...(assigned === undefined ? {} : { role_ref: assigned.role, mandate_digest: assigned.digest }),
    ...(reader?.readerModelRef === undefined ? {} : { reader_model_ref: reader.readerModelRef }),
    reader_is_local: reader?.readerIsLocal ?? false,
    reader_content_authorized: reader?.readerContentAuthorized ?? false,
    ...(reader?.contentPolicyDigest === undefined ? {} : { content_policy_digest: reader.contentPolicyDigest }),
  };
}
