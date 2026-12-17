// Row 26 (SJ-7c, SJ §2.6): the session binding at the hop. One builder of
// SessionContextBindingV1 serves both transports; it is built from verified
// facts only (SJ:246): the row 20 mandate verification, the memory identity,
// and the session carrier. The memory tool call wires the builder in
// registerEngramMemoryTools: the transport-level cases below drive the real
// MCP bridge. V-session, the golden carrier value below, is written by row 54
// in h2a; these bytes are what the two rows share.
import { createHash, createPrivateKey, createPublicKey, sign, type KeyObject } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { CompiledMcpRegistry } from '@sentropic/mcp-platform/registry';
import type { StpConnectorContext } from '@sentropic/mcp-platform/memory';
import { MEMORY_WIRE_PROFILE_ID, MEMORY_WIRE_PROFILE_ID_V2 } from '@sentropic/mcp-platform/memory';
import type { SessionContextBindingV1 } from '@sentropic/mcp-platform/memory';
import { canonicalizeMemoryJcs } from '../src/engram-memory/codec.js';
import { h2aNhiSpiffeId, type H2ANhiTrustBundleV1 } from '../src/nhi.js';
import {
  createInMemoryH2AMandateTrustRoot, H2A_MANDATE_HEADER, H2A_MANDATE_META_KEY, verifyH2AMandateCarrier,
} from '../src/runtime/h2a-mandate-verifier.js';
import {
  buildSessionContextBinding, H2A_SESSION_META_KEY, mcpMandateVerificationState,
  readSessionCallerFromJournalEnvelope, readSessionCallerFromMcpMeta, readSessionMandateHeader,
  type SessionBindingInputV1, type SessionCallerRefV1, type SessionMandateHeaderV1,
} from '../src/memory/session-binding.js';
import {
  callEngramMemoryTool, createEngramMemorySessionBindingActivation, registerEngramMemoryTools, ENGRAM_MEMORY_SESSION_BINDING_ACTIVATION_BRAND,
  type EngramMemoryBuiltin, type EngramMemorySessionBindingActivation,
  type EngramMemorySessionEntriesReaderV1, type EngramMemorySessionOwnershipCheckV1,
  type EngramMemoryTransportDefinition,
} from '../src/integrations/mcp/memory.js';
import { createModuleRegistry } from '../src/modules/registry.js';

const VECTOR_URL = new URL('./fixtures/h2a-session-carrier.vector.json', import.meta.url);
/** Recorded SHA-256 of V-session (plan10 vector rule): a change is a new file name, never an edit in place. */
const V_SESSION_SHA256 = 'b8f7c9f3e70088871998c70cdddf840fe8c06918f855b3af6228e1c739f60741';
const TRUST_DOMAIN = 'sj7c-binding.test';
/** Fixed clock, as the V-mandate vector: no case reads the wall clock. */
const NOW = '2026-12-02T00:00:00.000Z';
const CREATED_AT = '2026-12-01T00:00:00.000Z';
const IDENTITY = { tenantId: 'tenant:v-session', workspaceId: 'workspace:v-session' } as const;
const POLICY_DIGEST = `sha256:${'c'.repeat(64)}` as const;
const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

const sha256Hex = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const keys = new Map<string, { privateKey: KeyObject; pem: string; kid: string }>();
const key = (instance: string) => {
  const known = keys.get(instance);
  if (known) return known;
  const seed = createHash('sha256').update(`sentropic SJ-7c test seed/${instance}`, 'utf8').digest();
  const privateKey = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]), format: 'der', type: 'pkcs8' });
  const pem = createPublicKey(privateKey).export({ type: 'spki', format: 'pem' }).toString();
  // h2a nhiKeyFingerprint: computeHash(pem).slice(0, 12).
  const entry = { privateKey, pem, kid: `sha256:${sha256Hex(JSON.stringify(pem))}`.slice(0, 12) };
  keys.set(instance, entry);
  return entry;
};

/** A signed mandate carrier, built as the V-mandate builder makes one: the JCS
 * bytes of the envelope without `signatures`, Ed25519 from documented test seeds. */
const mandateCarrier = (
  name: string, rights: readonly string[], expiresAt = '2099-01-01T00:00:00.000Z', scope = 'workspace:v-session',
) => {
  const view = {
    protocol: 'sentropic.h2a', version: '0.1', id: `envelope:${name}`, type: 'event',
    actor: { instance: 'sj7c:principal', role: 'PRINCIPAL', scope }, artifactKind: 'MANDATE',
    body: {
      kind: 'MANDATE', id: `mandate:${name}`, instance: 'sj7c:agent', role: 'AGENTS',
      scope, rights, expiresAt,
    },
    createdAt: CREATED_AT,
  };
  const bytes = canonicalizeMemoryJcs(view);
  return {
    wireEnvelope: {
      ...view,
      signatures: [{ by: 'sj7c:principal', alg: 'ed25519', value: sign(null, Buffer.from(bytes, 'utf8'), key('sj7c:principal').privateKey).toString('base64') }],
    },
    envelopeDigest: `sha256:${sha256Hex(bytes)}`,
  };
};

const trustRoot = () => createInMemoryH2AMandateTrustRoot({
  trustDomain: TRUST_DOMAIN,
  bundles: ['sj7c:principal'].map((instance): H2ANhiTrustBundleV1 => ({
    spiffe_id: h2aNhiSpiffeId(TRUST_DOMAIN, instance), trust_domain: TRUST_DOMAIN,
    keys: [{ kid: key(instance).kid, kty: 'OKP', h2a_public_key_pem: key(instance).pem, h2a_use: 'h2a-envelope-signing' }],
  })),
});
const verify = (carrier: unknown, now = NOW) => verifyH2AMandateCarrier(carrier, trustRoot(), { now });

const loadVector = async () =>
  JSON.parse(await readFile(VECTOR_URL, 'utf8')) as { sessionPseudoId: string; derivedWorktreeId: string };
const mcpCall = (meta: unknown, toolArguments: unknown = {}) =>
  ({ transport: 'mcp' as const, meta, toolArguments });
const binding = (input: SessionBindingInputV1): SessionContextBindingV1 => {
  const built = buildSessionContextBinding(input);
  if (built === undefined) throw new Error('expected a session binding');
  return built;
};

describe('session binding at the hop', () => {
  it('t1: a mandate verified with memory:context:assemble gives a binding with tenant, workspace, worktree, session, role_ref and mandate_digest', async () => {
    const verification = await verify(mandateCarrier('context', ['memory:read', 'memory:capture', 'memory:context:assemble']));
    if (!verification.ok) throw new Error(`expected the mandate to verify, got ${verification.code}`);
    const vector = await loadVector();
    expect(binding({
      call: mcpCall({ [H2A_SESSION_META_KEY]: vector }),
      identity: IDENTITY,
      mandateVerification: { state: 'verified', verification },
    })).toEqual({
      tenant_id: 'tenant:v-session',
      workspace_id: 'workspace:v-session',
      derived_worktree_id: vector.derivedWorktreeId,
      session_pseudo_id: vector.sessionPseudoId,
      role_ref: 'AGENTS',
      mandate_digest: verification.mandate.envelopeDigest,
      reader_is_local: false,
      reader_content_authorized: false,
    });
  });

  it('t2: a memory identity and a confirmed absent mandate give a binding with neither role_ref nor mandate_digest', async () => {
    const vector = await loadVector();
    const built = binding({ call: mcpCall({ [H2A_SESSION_META_KEY]: vector }), identity: IDENTITY, mandateVerification: { state: 'absent' } });
    expect(built.tenant_id).toBe('tenant:v-session');
    expect(built.workspace_id).toBe('workspace:v-session');
    expect(built.derived_worktree_id).toBe(vector.derivedWorktreeId);
    expect(built.session_pseudo_id).toBe(vector.sessionPseudoId);
    expect('role_ref' in built).toBe(false);
    expect('mandate_digest' in built).toBe(false);
  });

  it('t3: no memory identity, or an unconfirmed, refused or failed verification, gives no binding', async () => {
    const vector = await loadVector();
    const carrier = { [H2A_SESSION_META_KEY]: vector };
    const withRight = await verify(mandateCarrier('context', ['memory:read', 'memory:context:assemble']));
    if (!withRight.ok) throw new Error('expected the mandate to verify');
    // No memory identity (D18): no binding, mandate or not.
    expect(buildSessionContextBinding({ call: mcpCall(carrier), mandateVerification: { state: 'verified', verification: withRight } })).toBeUndefined();
    // A mandate that fails a check (expired) is not an absent mandate: no binding.
    const expired = await verify(mandateCarrier('expired', ['memory:context:assemble'], '2026-01-01T00:00:00.000Z'));
    expect(expired.ok).toBe(false);
    expect(buildSessionContextBinding({
      call: mcpCall(carrier), identity: IDENTITY, mandateVerification: { state: 'refused', verification: expired },
    })).toBeUndefined();
    // A verified mandate without the right: no binding.
    const noRight = await verify(mandateCarrier('read-only', ['memory:read']));
    if (!noRight.ok) throw new Error('expected the mandate to verify');
    expect(buildSessionContextBinding({
      call: mcpCall(carrier), identity: IDENTITY, mandateVerification: { state: 'verified', verification: noRight },
    })).toBeUndefined();
    // A verification nobody ran is not an absent mandate either (t3): no binding.
    expect(buildSessionContextBinding({
      call: mcpCall(carrier), identity: IDENTITY, mandateVerification: { state: 'unverified' },
    })).toBeUndefined();
    // A mislabeled state is refused, never trusted: no binding.
    expect(buildSessionContextBinding({
      call: mcpCall(carrier), identity: IDENTITY,
      mandateVerification: { state: 'verified', verification: expired },
    })).toBeUndefined();
    // A JavaScript caller that omits the verification state gets no binding: omission is
    // never a confirmed absence.
    expect(buildSessionContextBinding({
      call: mcpCall(carrier), identity: IDENTITY,
    } as SessionBindingInputV1)).toBeUndefined();
  });

  it('N3: a verified mandate scoped to another workspace grants nothing in this workspace: no binding', async () => {
    const vector = await loadVector();
    // The mandate verifies, carries the right and names a workspace that is not
    // the one the caller's membership resolved to: the caller is not the
    // mandate's audience here, so it grants neither role nor digest (N3).
    const foreign = await verify(mandateCarrier('foreign-scope', ['memory:context:assemble'], undefined, 'workspace:elsewhere'));
    if (!foreign.ok) throw new Error('expected the foreign-scope mandate to verify');
    expect(buildSessionContextBinding({
      call: mcpCall({ [H2A_SESSION_META_KEY]: vector }), identity: IDENTITY,
      mandateVerification: { state: 'verified', verification: foreign },
    })).toBeUndefined();
  });

  // PD-21 (plan10:369): t4 needs a record, in cluster-mesh, of which caller noted a
  // session, and SJ:246 excludes the engram journal as its source. That record is
  // the neutral session-db of row 27b (#1174): the storage module id exists with no
  // assets and no noting-caller store at this base, and chat-core/chat-server carry
  // no sessionPseudoId. The case stays it.todo until #1174 merges, then it reads
  // `getSessionEntry(...).subjectRef`; the ownership seam it will exercise is
  // already wired in the transport (assertSessionOwnership below), and no store
  // is invented here.
  it.todo('t4: a session noted by another caller gives no binding');

  // B1: the journal HTTP integration gate. The `journal` call shape of the
  // builder and `readSessionCallerFromJournalEnvelope` exist for the engram
  // journal HTTP handler whose envelope members (S1:330, S1:333) land with the
  // engram journal API row. That handler is the one production caller of the
  // journal shape; it does not exist at this base, and no production code may
  // wire a journal binding before that row lands. This case blocks the
  // journal-integration claim of this row: it flips from todo exactly when
  // that row wires the handler through this builder, with the same ownership
  // activation and row 20 verification as the MCP hop below. The round-4
  // disposition of the dependency it holds open: the producer's carrier bytes
  // are pinned by the shared V-session vector above (written by h2a row 54),
  // the consumer's wiring belongs to the engram journal API row — no numbered
  // issue for that row exists at this base — and until it lands this todo and
  // the reader's contract (`readSessionCallerFromJournalEnvelope`) are the
  // tracked gate, with the journal shape verified only at the builder level
  // (t5, t6).
  it.todo('t7: the journal HTTP handler builds its binding through this builder (S1:330, S1:333)');

  it('t5: the worktree and the session come from the session carrier or from the envelope, and a tool argument that names them is ignored', async () => {
    // The golden vector: the committed bytes are the canonical JCS form of the one
    // `params._meta['sentropic.h2a.session']` value, and the digest is pinned.
    const raw = await readFile(VECTOR_URL, 'utf8');
    expect(sha256Hex(raw)).toBe(V_SESSION_SHA256);
    const vector = JSON.parse(raw) as { sessionPseudoId: string; derivedWorktreeId: string };
    expect(`${canonicalizeMemoryJcs(vector)}\n`).toBe(raw);
    // Canonicality is a property of the shared vector bytes and of the canonical
    // serialization, never of the runtime carrier: the reader receives a parsed
    // JSON value, so member order carries no meaning and no check exists on it.
    const reordered = { sessionPseudoId: vector.sessionPseudoId, derivedWorktreeId: vector.derivedWorktreeId };
    expect(readSessionCallerFromMcpMeta({ [H2A_SESSION_META_KEY]: reordered })).toEqual(vector);
    expect(canonicalizeMemoryJcs(readSessionCallerFromMcpMeta({ [H2A_SESSION_META_KEY]: reordered })))
      .toBe(canonicalizeMemoryJcs(vector));
    // A tool argument that names the worktree or the session, in every spelling a model might try.
    const decoyArguments = {
      derived_worktree_id: `wt:${'0'.repeat(64)}`, session_pseudo_id: 'session:decoy',
      derivedWorktreeId: 'wt:decoy', sessionPseudoId: 'session:decoy',
      worktree: 'wt:decoy', session: 'session:decoy',
    };
    const onMcp = binding({
      call: mcpCall({ [H2A_SESSION_META_KEY]: vector }, decoyArguments),
      identity: IDENTITY, mandateVerification: { state: 'absent' },
    });
    expect(onMcp.derived_worktree_id).toBe(vector.derivedWorktreeId);
    expect(onMcp.session_pseudo_id).toBe(vector.sessionPseudoId);
    // On the journal call the same two values are envelope members (S1:330, S1:333).
    const onJournal = binding({
      call: { transport: 'journal', envelope: { sessionPseudoId: vector.sessionPseudoId, derivedWorktreeId: vector.derivedWorktreeId } },
      identity: IDENTITY, mandateVerification: { state: 'absent' },
    });
    expect(onJournal.derived_worktree_id).toBe(vector.derivedWorktreeId);
    expect(onJournal.session_pseudo_id).toBe(vector.sessionPseudoId);
    // No carrier on the MCP call: the worktree and the session have no other source.
    expect(buildSessionContextBinding({
      call: mcpCall({}, decoyArguments), identity: IDENTITY, mandateVerification: { state: 'absent' },
    })).toBeUndefined();
  });

  it('t6: one builder serves both transports byte for byte, it builds with the journal off, and with no receipt the reader facts are the closed defaults', async () => {
    const vector = await loadVector();
    const verification = await verify(mandateCarrier('equivalence', ['memory:context:assemble']));
    if (!verification.ok) throw new Error('expected the mandate to verify');
    const readerFacts = {
      readerModelRef: 'fixture:reader', readerIsLocal: true, readerContentAuthorized: true, contentPolicyDigest: POLICY_DIGEST,
    };
    // The same facts on both transports: mandated, unassigned and verified-reader
    // cases all serialize to identical canonical bytes.
    for (const extra of [
      { mandateVerification: { state: 'verified', verification } as const },
      { mandateVerification: { state: 'absent' } as const },
      { mandateVerification: { state: 'absent' } as const, readerFacts },
    ] as const) {
      const onMcp = binding({
        call: mcpCall({ [H2A_SESSION_META_KEY]: vector }), identity: IDENTITY, journalEnabled: false, ...extra,
      });
      const onJournal = binding({
        call: { transport: 'journal', envelope: { sessionPseudoId: vector.sessionPseudoId, derivedWorktreeId: vector.derivedWorktreeId } },
        identity: IDENTITY, journalEnabled: false, ...extra,
      });
      expect(canonicalizeMemoryJcs(onJournal)).toBe(canonicalizeMemoryJcs(onMcp));
    }
    // With the journal off it still builds: the journal state never gates the build (SJ:246).
    const onMcp = binding({ call: mcpCall({ [H2A_SESSION_META_KEY]: vector }), identity: IDENTITY, mandateVerification: { state: 'absent' } });
    expect(binding({
      call: mcpCall({ [H2A_SESSION_META_KEY]: vector }), identity: IDENTITY, journalEnabled: true, mandateVerification: { state: 'absent' },
    })).toEqual(onMcp);
    expect(binding({
      call: mcpCall({ [H2A_SESSION_META_KEY]: vector }), identity: IDENTITY, mandateVerification: { state: 'absent' },
    })).toEqual(onMcp);
    // With no receipt the reader facts are the closed defaults (SJ:262): the reader is
    // external and not authorized, and no field is ever null (SJ §12).
    expect(onMcp.reader_is_local).toBe(false);
    expect(onMcp.reader_content_authorized).toBe(false);
    expect('reader_model_ref' in onMcp).toBe(false);
    expect('content_policy_digest' in onMcp).toBe(false);
  });

  it('N2: the HTTP mandate header keeps presence apart from its value: valid, malformed, conflicting and undecodable carriers', async () => {
    const vector = await loadVector();
    const carrier = mandateCarrier('header', ['memory:context:assemble']);
    // The HTTP carrier is the base64url of the JCS bytes of the `_meta` value.
    const wire = Buffer.from(canonicalizeMemoryJcs(carrier), 'utf8').toString('base64url');
    // The exact composition the hop performs: the transport reads the raw
    // headers, the state computation consumes presence and value, the builder
    // consumes the state.
    const state = (header: SessionMandateHeaderV1 | undefined, meta?: unknown) =>
      mcpMandateVerificationState({
        ...(meta === undefined ? {} : { meta }), header, trustRoot: trustRoot(), now: NOW,
      });
    // No headers ride the call, or the record names no mandate header: the
    // confirmed absence of the HTTP carrier.
    expect(readSessionMandateHeader(undefined)).toEqual({ present: false });
    expect(readSessionMandateHeader({ 'x-mcp-client-id': 'codex' })).toEqual({ present: false });
    expect(await state(undefined)).toEqual({ state: 'absent' });
    // A valid carrier, in both representations the hop decodes.
    for (const headers of [new Headers({ [H2A_MANDATE_HEADER]: wire }), { [H2A_MANDATE_HEADER]: wire }]) {
      const header = readSessionMandateHeader(headers);
      expect(header).toEqual({ present: true, value: wire });
      const verified = await state(header);
      if (verified.state !== 'verified' || !verified.verification.ok) {
        throw new Error(`expected the header carrier to verify, got ${verified.state}`);
      }
      expect(binding({
        call: mcpCall({ [H2A_SESSION_META_KEY]: vector }), identity: IDENTITY, mandateVerification: verified,
      })).toMatchObject({ role_ref: 'AGENTS', mandate_digest: carrier.envelopeDigest });
    }
    // A malformed value is a refusal, never an absence.
    expect((await state(readSessionMandateHeader(new Headers({ [H2A_MANDATE_HEADER]: 'not-base64url!' })))).state)
      .toBe('refused');
    // A header present in a representation the hop does not decode — an SDK
    // array of repeated values, a null — stays PRESENT and fails closed (N2):
    // never a confirmed absence that would attach the unassigned binding.
    for (const headers of [{ [H2A_MANDATE_HEADER]: [wire] }, { [H2A_MANDATE_HEADER]: null }]) {
      const header = readSessionMandateHeader(headers);
      expect(header).toEqual({ present: true });
      const refused = await state(header);
      expect(refused.state).toBe('refused');
      if (refused.state === 'refused') {
        expect(refused.verification.ok).toBe(false);
        expect(refused.verification.code).toBe('INVALID_CARRIER');
      }
      expect(buildSessionContextBinding({
        call: mcpCall({ [H2A_SESSION_META_KEY]: vector }), identity: IDENTITY, mandateVerification: refused,
      })).toBeUndefined();
    }
    // Conflicting carriers: the header and `_meta` name different mandates.
    const other = mandateCarrier('other', ['memory:context:assemble']);
    const conflict = await state(readSessionMandateHeader(new Headers({ [H2A_MANDATE_HEADER]: wire })),
      { [H2A_MANDATE_META_KEY]: other });
    expect(conflict.state).toBe('refused');
    expect(buildSessionContextBinding({
      call: mcpCall({ [H2A_SESSION_META_KEY]: vector, [H2A_MANDATE_META_KEY]: other }), identity: IDENTITY,
      mandateVerification: conflict,
    })).toBeUndefined();
  });

  it('R3-2: the header record is matched case-insensitively, and two differently-cased spellings of the header are a conflicting representation, never an absence', async () => {
    const vector = await loadVector();
    const carrier = mandateCarrier('r32-header', ['memory:context:assemble']);
    const wire = Buffer.from(canonicalizeMemoryJcs(carrier), 'utf8').toString('base64url');
    const state = (header: SessionMandateHeaderV1 | undefined) =>
      mcpMandateVerificationState({ header, trustRoot: trustRoot(), now: NOW });
    // No SDK is trusted to have normalized a record's keys (R3-2): the wire
    // name of the header, in a spelling a server framework hands over, still
    // names the header.
    const mixed = 'X-Sentropic-H2A-Mandate';
    const header = readSessionMandateHeader({ [mixed]: wire });
    expect(header).toEqual({ present: true, value: wire });
    const verified = await state(header);
    if (verified.state !== 'verified' || !verified.verification.ok) {
      throw new Error(`expected the differently-cased header carrier to verify, got ${verified.state}`);
    }
    expect(binding({
      call: mcpCall({ [H2A_SESSION_META_KEY]: vector }), identity: IDENTITY, mandateVerification: verified,
    })).toMatchObject({ role_ref: 'AGENTS', mandate_digest: carrier.envelopeDigest });
    // A differently-cased value the hop does not decode keeps presence (N2).
    expect(readSessionMandateHeader({ [mixed]: [wire] })).toEqual({ present: true });
    // Two differently-cased keys naming the header are conflicting
    // representations of one header: present with no value — refused, never
    // the confirmed absence that would attach the unassigned binding.
    const other = Buffer.from(canonicalizeMemoryJcs(mandateCarrier('r32-other', ['memory:context:assemble'])), 'utf8').toString('base64url');
    for (const conflict of [{ [H2A_MANDATE_HEADER]: wire, [mixed]: wire }, { [H2A_MANDATE_HEADER]: wire, [mixed]: other }]) {
      const malformed = readSessionMandateHeader(conflict);
      expect(malformed).toEqual({ present: true });
      const refused = await state(malformed);
      expect(refused.state).toBe('refused');
      if (refused.state === 'refused') {
        expect(refused.verification.ok).toBe(false);
        expect(refused.verification.code).toBe('INVALID_CARRIER');
      }
      expect(buildSessionContextBinding({
        call: mcpCall({ [H2A_SESSION_META_KEY]: vector }), identity: IDENTITY, mandateVerification: refused,
      })).toBeUndefined();
    }
  });

  it('R3-3: a malformed header is refused before and independently of trust-root availability, and a structurally valid carrier nobody can verify stays unverified', async () => {
    const vector = await loadVector();
    const carrier = mandateCarrier('r33', ['memory:context:assemble']);
    const wire = Buffer.from(canonicalizeMemoryJcs(carrier), 'utf8').toString('base64url');
    // No trust root rides the state computation: whatever it classifies, it
    // classifies before any verification could have run.
    const bare = (header?: SessionMandateHeaderV1) => mcpMandateVerificationState({ header, now: NOW });
    // A representation the transport cannot decode, with no trust root:
    // refused, never unverified (R3-3).
    const undecodable = await bare(readSessionMandateHeader({ [H2A_MANDATE_HEADER]: [wire] }));
    expect(undecodable.state).toBe('refused');
    if (undecodable.state === 'refused') expect(undecodable.verification.code).toBe('INVALID_CARRIER');
    // A header value that is not the base64url of JCS bytes, with no trust
    // root: structurally undecodable, so refused, never unverified.
    const malformed = await bare(readSessionMandateHeader(new Headers({ [H2A_MANDATE_HEADER]: 'not-base64url!' })));
    expect(malformed.state).toBe('refused');
    if (malformed.state === 'refused') expect(malformed.verification.code).toBe('INVALID_CARRIER');
    // The state distinction (B2): a structurally valid carrier with no trust
    // root is the one case that stays unverified — malformed is refused,
    // verifiable is unverified, and never the other way around.
    const valid = await bare(readSessionMandateHeader(new Headers({ [H2A_MANDATE_HEADER]: wire })));
    expect(valid.state).toBe('unverified');
    // All three states attach no binding: refusal and unverifiability differ
    // as states, not as outcomes.
    for (const mandateVerification of [undecodable, malformed, valid]) {
      expect(buildSessionContextBinding({
        call: mcpCall({ [H2A_SESSION_META_KEY]: vector }), identity: IDENTITY, mandateVerification,
      })).toBeUndefined();
    }
  });

  it('R4-3: an own undefined header value is not a representation: ignored before presence and conflict, consistently for one key and several', async () => {
    const vector = await loadVector();
    const carrier = mandateCarrier('r43', ['memory:context:assemble']);
    const wire = Buffer.from(canonicalizeMemoryJcs(carrier), 'utf8').toString('base64url');
    const mixed = 'X-Sentropic-H2A-Mandate';
    const state = (header: SessionMandateHeaderV1 | undefined) =>
      mcpMandateVerificationState({ header, trustRoot: trustRoot(), now: NOW });
    // A key holding undefined is absent — one key or two differently-cased
    // ones — and never poisons a real header spelled differently in the
    // same record (R4-3): single-key and multi-key records agree.
    expect(readSessionMandateHeader({ [H2A_MANDATE_HEADER]: undefined })).toEqual({ present: false });
    expect(readSessionMandateHeader({ [H2A_MANDATE_HEADER]: undefined, [mixed]: undefined })).toEqual({ present: false });
    // A default-key spread (`{ ...defaults, ...incoming }`) leaves the
    // optional key explicitly undefined beside the incoming header: the
    // real representation is still read, with its value.
    const header = readSessionMandateHeader({ [H2A_MANDATE_HEADER]: undefined, [mixed]: wire });
    expect(header).toEqual({ present: true, value: wire });
    const verified = await state(header);
    if (verified.state !== 'verified' || !verified.verification.ok) {
      throw new Error(`expected the unpoisoned header carrier to verify, got ${verified.state}`);
    }
    expect(binding({
      call: mcpCall({ [H2A_SESSION_META_KEY]: vector }), identity: IDENTITY, mandateVerification: verified,
    })).toMatchObject({ role_ref: 'AGENTS', mandate_digest: carrier.envelopeDigest });
    // An undefined key never manufactures a conflict either: the refusal
    // comes from the real undecodable representation alone.
    const undecodable = readSessionMandateHeader({ [H2A_MANDATE_HEADER]: undefined, [mixed]: [wire] });
    expect(undecodable).toEqual({ present: true });
    const refused = await state(undecodable);
    expect(refused.state).toBe('refused');
    if (refused.state === 'refused') expect(refused.verification.code).toBe('INVALID_CARRIER');
    expect(buildSessionContextBinding({
      call: mcpCall({ [H2A_SESSION_META_KEY]: vector }), identity: IDENTITY, mandateVerification: refused,
    })).toBeUndefined();
  });

  it('R4-4: a malformed _meta carrier and a _meta-versus-header mismatch are refused before and independently of trust-root availability', async () => {
    const vector = await loadVector();
    const carrier = mandateCarrier('r44', ['memory:context:assemble']);
    const wire = Buffer.from(canonicalizeMemoryJcs(carrier), 'utf8').toString('base64url');
    // No trust root rides the state computation: whatever it classifies, it
    // classifies before any verification could have run (R3-3) — and the
    // `_meta` failure shapes join the header ones (R4-4).
    const bare = (meta?: unknown, header?: SessionMandateHeaderV1) =>
      mcpMandateVerificationState({ ...(meta === undefined ? {} : { meta }), header, now: NOW });
    // A malformed `_meta` carrier: a present value that is not the signed
    // bytes — an NFC-unstable string inside it — fails the structural read,
    // refused with no trust root, never unverified.
    const malformed = await bare({ [H2A_MANDATE_META_KEY]: { ...carrier, note: 'e\u0301' } });
    expect(malformed.state).toBe('refused');
    if (malformed.state === 'refused') expect(malformed.verification.code).toBe('INVALID_CARRIER');
    // A `_meta` that names another mandate than the header: the structural
    // read refuses the mismatch before the trust-root check, `INVALID_DIGEST`.
    const other = mandateCarrier('r44-other', ['memory:context:assemble']);
    const mismatch = await bare(
      { [H2A_MANDATE_META_KEY]: other },
      readSessionMandateHeader(new Headers({ [H2A_MANDATE_HEADER]: wire })),
    );
    expect(mismatch.state).toBe('refused');
    if (mismatch.state === 'refused') expect(mismatch.verification.code).toBe('INVALID_DIGEST');
    // The state partition (B2) holds for the `_meta` shapes too: only the
    // structurally valid pair nobody verified stays unverified — malformed is
    // refused, verifiable is unverified, and never the other way around.
    const valid = await bare(
      { [H2A_MANDATE_META_KEY]: carrier },
      readSessionMandateHeader(new Headers({ [H2A_MANDATE_HEADER]: wire })),
    );
    expect(valid.state).toBe('unverified');
    // Both refusals attach no binding: refusal and unverifiability differ as
    // states, not as outcomes.
    for (const mandateVerification of [malformed, mismatch, valid]) {
      expect(buildSessionContextBinding({
        call: mcpCall({ [H2A_SESSION_META_KEY]: vector }), identity: IDENTITY, mandateVerification,
      })).toBeUndefined();
    }
  });

  it('m1: malformed carriers and a missing identity fail closed: no carrier, no binding', async () => {
    const vector = await loadVector();
    // The MCP carrier is a closed record with exactly the two fields (SJ:874):
    // a wrong shape, an unexpected member, or a wrong type is no carrier at all.
    const mcpMeta: readonly unknown[] = [
      undefined, null, 'sentropic.h2a.session', 7, [], {},
      { [H2A_SESSION_META_KEY]: undefined }, { [H2A_SESSION_META_KEY]: null },
      { [H2A_SESSION_META_KEY]: 'session:v-session' }, { [H2A_SESSION_META_KEY]: [vector] },
      { [H2A_SESSION_META_KEY]: { sessionPseudoId: vector.sessionPseudoId } },
      { [H2A_SESSION_META_KEY]: { sessionPseudoId: vector.sessionPseudoId, derivedWorktreeId: vector.derivedWorktreeId, issuer: 'sj7c' } },
      { [H2A_SESSION_META_KEY]: { sessionPseudoId: '', derivedWorktreeId: vector.derivedWorktreeId } },
      { [H2A_SESSION_META_KEY]: { sessionPseudoId: vector.sessionPseudoId, derivedWorktreeId: '' } },
      { [H2A_SESSION_META_KEY]: { sessionPseudoId: 7, derivedWorktreeId: vector.derivedWorktreeId } },
    ];
    for (const meta of mcpMeta) {
      expect(readSessionCallerFromMcpMeta(meta)).toBeUndefined();
      expect(buildSessionContextBinding({
        call: mcpCall(meta), identity: IDENTITY, mandateVerification: { state: 'absent' },
      })).toBeUndefined();
    }
    // The journal call reads only its two envelope members: anything else is no
    // carrier. Extra members stay allowed: the envelope is engram's enclosing
    // contract, not a closed record (S1:330, S1:333).
    const journalEnvelopes: readonly unknown[] = [
      undefined, null, 'envelope', [], {},
      { sessionPseudoId: vector.sessionPseudoId },
      { derivedWorktreeId: vector.derivedWorktreeId },
      { sessionPseudoId: '', derivedWorktreeId: vector.derivedWorktreeId },
      { sessionPseudoId: vector.sessionPseudoId, derivedWorktreeId: 7 },
    ];
    for (const envelope of journalEnvelopes) {
      expect(readSessionCallerFromJournalEnvelope(envelope)).toBeUndefined();
      expect(buildSessionContextBinding({
        call: { transport: 'journal', envelope }, identity: IDENTITY, mandateVerification: { state: 'absent' },
      })).toBeUndefined();
    }
    // Missing identity with no mandate: no binding even with a good carrier (D18).
    expect(buildSessionContextBinding({
      call: mcpCall({ [H2A_SESSION_META_KEY]: vector }), mandateVerification: { state: 'absent' },
    })).toBeUndefined();
  });
});

// The transport cases drive the real MCP bridge over the SDK in-memory transport:
// the wire bytes carry `params._meta` exactly as a client sends them, and the
// captured context is what the memory runtime would project. The runtime itself
// is a probe: this spec holds no PostgreSQL dependency.
const TRANSPORT_TOOL: Tool = { name: 'engram_memory_search', inputSchema: { type: 'object' } };
const TRANSPORT_LIMITS = {
  maxSchemaBytes: 1048576, maxSchemaDepth: 64, maxRequestBytes: 2097152,
  maxArgumentBytes: 1048576, maxArgumentDepth: 64, maxResultBytes: 2097152, maxResultDepth: 64,
} as const;
const TRANSPORT_DIGEST = `sha256:${'a'.repeat(64)}` as const;
/** The host context the resolver returns: the A03 binding carries the authoritative
 * membership identity (tenant, workspace) the hop reads, never a request value. */
const hopContext = (wireProfile?: string, preAttachedSessionBinding?: SessionContextBindingV1): StpConnectorContext => ({
  requestId: 'request-sj7c', correlationId: 'correlation-sj7c', auditId: 'audit-sj7c',
  principal: {
    sub: 'user-sj7c', claims: { sub: 'user-sj7c', tid: 'tenant:v-session' },
    scopes: ['mcp:tools:invoke'], tenantRef: 'tenant:v-session', authTime: NOW,
  },
  surface: 'backend', session: { mcpSessionId: 'session-sj7c' },
  tenantRef: 'tenant:v-session', workspaceRef: 'workspace:v-session', connectorInstanceId: 'connector-sj7c',
  consentRefs: [], grantRefs: [], connectorConfig: {},
  getSecret: async () => { throw new Error('the session-binding probe exposes no secret'); },
  audit: { emit: async () => undefined }, logger: undefined,
  ...(wireProfile === undefined ? {} : { memoryWireProfileId: wireProfile }),
  memory: {
    expectedActiveGeneration: '1', expectedPolicyEpoch: '1', now: NOW,
    binding: {
      issuer: 'issuer-sj7c', sub: 'user-sj7c', tid: 'tenant:v-session', claims: ['sub', 'tid'],
      claims_provenance_receipt: TRANSPORT_DIGEST, principal_namespace: 'namespace-sj7c', principal_id: 'user-sj7c',
      tenant_id: 'tenant:v-session', tenant_membership_receipt: TRANSPORT_DIGEST,
      tenant_resolution_source: 'authoritative_membership', workspace_id: 'workspace:v-session',
      agent_id: 'agent-sj7c', mcp_client_id: 'client-sj7c', logical_session_ref: 'session-sj7c',
      transport_attachment_ref: 'attachment-sj7c', connection_proof_digest: TRANSPORT_DIGEST,
      publisher_id: 'sentropic.engram.memory', provider_id: 'sentropic.engram.memory', connector_id: 'engram-memory',
      connector_instance_ref: 'connector-sj7c', selected_source_id: 'mcp:engram-memory', store_id: 'store-sj7c',
      scope_ref: 'scope-sj7c', purpose_ref: 'purpose-sj7c', active_generation: '1', policy_epoch: '1',
      audit_id: 'audit-sj7c', correlation_ref: 'correlation-sj7c', deadline_at: '2026-12-02T00:00:30.000Z',
      cancellation_ref: 'cancellation-sj7c', issued_at: NOW, channel_binding: 'in_process_verified',
      transport_scopes: ['mcp:tools:invoke'], neutral_credential: 'credential-sj7c',
      ...(preAttachedSessionBinding === undefined ? {} : { session_binding: preAttachedSessionBinding }),
    },
  },
});

const hopDefinition = (
  activation?: EngramMemoryTransportDefinition['sessionBinding'],
  wireProfile: string = MEMORY_WIRE_PROFILE_ID_V2,
  preAttachedSessionBinding?: SessionContextBindingV1,
): EngramMemoryTransportDefinition => ({
  resolveContext: async () => hopContext(wireProfile, preAttachedSessionBinding),
  limits: TRANSPORT_LIMITS,
  formatFailure: () => ({ isError: true, content: [{ type: 'text', text: 'Memory tool invocation refused' }] }),
  ...(activation === undefined ? {} : { sessionBinding: activation }),
});

/** The explicit test seam of R4-2: transport registration refuses an unbranded
 * activation literal, so every stand-in ownership check below carries the
 * production brand by hand — the spec alone does this, never production code. */
const brandedActivation = (
  assertSessionOwnership: EngramMemorySessionBindingActivation['assertSessionOwnership'],
  mandateTrustRoot?: EngramMemorySessionBindingActivation['mandateTrustRoot'],
): EngramMemorySessionBindingActivation => ({
  [ENGRAM_MEMORY_SESSION_BINDING_ACTIVATION_BRAND]: 'EngramMemorySessionBindingActivation',
  ...(mandateTrustRoot === undefined ? {} : { mandateTrustRoot }),
  assertSessionOwnership,
});

const hopTransport = async (
  definition: EngramMemoryTransportDefinition,
  call: { readonly args?: Record<string, unknown>; readonly meta?: Record<string, unknown> },
) => {
  const captured: StpConnectorContext[] = [];
  const runtime = {
    server: {
      listTools: async () => ({ tools: [TRANSPORT_TOOL] }),
      callTool: async (_tool: string, _args: unknown, ctx: StpConnectorContext) => {
        captured.push(ctx);
        return { content: [{ type: 'text', text: 'session-binding probe' }] };
      },
    },
  };
  const builtin = {
    providerId: 'sentropic.engram.memory', version: '1.0.0', capabilities: [TRANSPORT_TOOL.name],
    parameterSchema: { type: 'object' }, runtime: () => runtime,
    load: () => Promise.reject(new Error('the transport probe never loads the builtin')),
  } as unknown as EngramMemoryBuiltin;
  const registry = {
    providers: new Map(), tools: new Map(),
    resolveTool: (name: string) => name === TRANSPORT_TOOL.name
      ? {
        providerId: 'sentropic.engram.memory', inputSchema: TRANSPORT_TOOL.inputSchema, capabilityName: name,
        values: {}, requiredScopes: [], requiredClaims: [], entry: {},
      }
      : undefined,
  } as unknown as CompiledMcpRegistry;
  const server = new Server({ name: 'session-binding-hop', version: '1.0.0' }, { capabilities: { tools: {} } });
  await registerEngramMemoryTools(server, { modules: createModuleRegistry(), registry, builtin, definition });
  const client = new Client({ name: 'session-binding-client', version: '1.0.0' });
  const [caller, receiver] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(receiver);
    await client.connect(caller);
    const result = await client.callTool({
      name: TRANSPORT_TOOL.name,
      ...(call.args === undefined ? {} : { arguments: call.args }),
      ...(call.meta === undefined ? {} : { _meta: call.meta }),
    });
    return { result, captured };
  } finally {
    await client.close();
    await server.close();
  }
};

describe('session binding at the transport: the hop wires the builder into the memory tool call', () => {
  it('a verified mandate attaches role_ref and mandate_digest, and a confirmed absent mandate attaches the unassigned binding', async () => {
    const vector = await loadVector();
    const verification = await verify(mandateCarrier('transport', ['memory:context:assemble']));
    if (!verification.ok) throw new Error(`expected the mandate to verify, got ${verification.code}`);
    const mandated = await hopTransport(hopDefinition(brandedActivation(async () => true, trustRoot())), {
      meta: {
        [H2A_SESSION_META_KEY]: vector,
        [H2A_MANDATE_META_KEY]: mandateCarrier('transport', ['memory:context:assemble']),
      },
    });
    expect(mandated.result.isError).not.toBe(true);
    expect(mandated.captured).toHaveLength(1);
    expect(mandated.captured[0]!.memory!.binding.session_binding).toEqual({
      tenant_id: 'tenant:v-session', workspace_id: 'workspace:v-session',
      derived_worktree_id: vector.derivedWorktreeId, session_pseudo_id: vector.sessionPseudoId,
      role_ref: 'AGENTS', mandate_digest: verification.mandate.envelopeDigest,
      reader_is_local: false, reader_content_authorized: false,
    });
    // No mandate carrier on the call: the confirmed absence is the unassigned case (D16).
    const unassigned = await hopTransport(hopDefinition(brandedActivation(async () => true)), {
      meta: { [H2A_SESSION_META_KEY]: vector },
    });
    const unassignedBinding = unassigned.captured[0]!.memory!.binding.session_binding;
    expect(unassignedBinding).toEqual({
      tenant_id: 'tenant:v-session', workspace_id: 'workspace:v-session',
      derived_worktree_id: vector.derivedWorktreeId, session_pseudo_id: vector.sessionPseudoId,
      reader_is_local: false, reader_content_authorized: false,
    });
    expect('role_ref' in (unassignedBinding ?? {})).toBe(false);
    expect('mandate_digest' in (unassignedBinding ?? {})).toBe(false);
  });

  it('a tool argument cannot set a carrier or a role: the binding reads the wire carrier and the host identity', async () => {
    const vector = await loadVector();
    const decoyArguments = {
      derived_worktree_id: `wt:${'0'.repeat(64)}`, session_pseudo_id: 'session:decoy',
      derivedWorktreeId: 'wt:decoy', sessionPseudoId: 'session:decoy',
      role_ref: 'PRINCIPAL', mandate_digest: `sha256:${'0'.repeat(64)}`,
    };
    const probe = await hopTransport(hopDefinition(brandedActivation(async () => true)), {
      args: decoyArguments, meta: { [H2A_SESSION_META_KEY]: vector },
    });
    expect(probe.result.isError).not.toBe(true);
    const attached = probe.captured[0]!.memory!.binding.session_binding;
    expect(attached!.derived_worktree_id).toBe(vector.derivedWorktreeId);
    expect(attached!.session_pseudo_id).toBe(vector.sessionPseudoId);
    expect(attached!.tenant_id).toBe('tenant:v-session');
    expect(attached!.workspace_id).toBe('workspace:v-session');
    // The decoy role_ref and mandate_digest in the arguments granted nothing.
    expect('role_ref' in attached!).toBe(false);
    expect('mandate_digest' in attached!).toBe(false);
  });

  it('a refused or unverified mandate, an ownership refusal, a non-v2 wire profile, no activation, or no carrier attaches no session binding, and the call proceeds', async () => {
    const vector = await loadVector();
    const sessionBinding = (captured: readonly StpConnectorContext[]) => captured[0]!.memory!.binding.session_binding;
    // A mandate that fails a check (expired) is not an absent one: no binding.
    const refused = await hopTransport(hopDefinition(brandedActivation(async () => true, trustRoot())), {
      meta: {
        [H2A_SESSION_META_KEY]: vector,
        [H2A_MANDATE_META_KEY]: mandateCarrier('expired', ['memory:context:assemble'], '2026-01-01T00:00:00.000Z'),
      },
    });
    expect(refused.result.isError).not.toBe(true);
    expect(sessionBinding(refused.captured)).toBeUndefined();
    // A carrier nobody can verify (no trust root) is unverified, never absent: no binding.
    const unverified = await hopTransport(hopDefinition(brandedActivation(async () => true)), {
      meta: {
        [H2A_SESSION_META_KEY]: vector,
        [H2A_MANDATE_META_KEY]: mandateCarrier('unverified', ['memory:context:assemble']),
      },
    });
    expect(sessionBinding(unverified.captured)).toBeUndefined();
    // The t4 ownership gate: a session the check does not admit gives no binding. The
    // check itself is the row 27b session-db; here it is a stand-in returning false.
    const notOwned = await hopTransport(hopDefinition(brandedActivation(async () => false)), {
      meta: { [H2A_SESSION_META_KEY]: vector },
    });
    expect(notOwned.result.isError).not.toBe(true);
    expect(sessionBinding(notOwned.captured)).toBeUndefined();
    // The closed v1 record carries no session binding: only the v2 wire profile does.
    const v1 = await hopTransport(hopDefinition(brandedActivation(async () => true), MEMORY_WIRE_PROFILE_ID), {
      meta: { [H2A_SESSION_META_KEY]: vector },
    });
    expect(sessionBinding(v1.captured)).toBeUndefined();
    // No activation supplied: the hop attaches nothing, exactly as before this row.
    const off = await hopTransport(hopDefinition(), { meta: { [H2A_SESSION_META_KEY]: vector } });
    expect(sessionBinding(off.captured)).toBeUndefined();
    // No carrier on the wire: the worktree and the session have no other source.
    const bare = await hopTransport(hopDefinition(brandedActivation(async () => true)), { meta: {} });
    expect(sessionBinding(bare.captured)).toBeUndefined();
    expect(bare.result.isError).not.toBe(true);
  });

  it('N1: a refusal guarantees that no session binding exists: a pre-attached binding never survives it, and success replaces it', async () => {
    const vector = await loadVector();
    // A binding that arrived pre-attached on the host context: whatever put it
    // there, no refusal at this boundary may propagate it (N1).
    const preAttached: SessionContextBindingV1 = {
      tenant_id: 'tenant:v-session', workspace_id: 'workspace:v-session',
      derived_worktree_id: `wt:${'9'.repeat(64)}`, session_pseudo_id: 'session:pre-attached',
      reader_is_local: true, reader_content_authorized: true,
    };
    const refused = async (
      definition: EngramMemoryTransportDefinition,
      call: { readonly args?: Record<string, unknown>; readonly meta?: Record<string, unknown> },
    ): Promise<StpConnectorContext> => (await hopTransport(definition, call)).captured[0]!;
    const noSessionBinding = (ctx: StpConnectorContext): void => {
      expect('session_binding' in ctx.memory!.binding).toBe(false);
    };
    // An ownership refusal, a refused (expired) mandate, a carrier nobody can
    // verify, no carrier at all, and a non-v2 wire profile: every refusal.
    noSessionBinding(await refused(hopDefinition(brandedActivation(async () => false), MEMORY_WIRE_PROFILE_ID_V2, preAttached), { meta: { [H2A_SESSION_META_KEY]: vector } }));
    noSessionBinding(await refused(hopDefinition(brandedActivation(async () => true, trustRoot()), MEMORY_WIRE_PROFILE_ID_V2, preAttached), { meta: { [H2A_SESSION_META_KEY]: vector, [H2A_MANDATE_META_KEY]: mandateCarrier('n1-expired', ['memory:context:assemble'], '2026-01-01T00:00:00.000Z') } }));
    noSessionBinding(await refused(hopDefinition(brandedActivation(async () => true), MEMORY_WIRE_PROFILE_ID_V2, preAttached), { meta: { [H2A_SESSION_META_KEY]: vector, [H2A_MANDATE_META_KEY]: mandateCarrier('n1-unverified', ['memory:context:assemble']) } }));
    noSessionBinding(await refused(hopDefinition(brandedActivation(async () => true), MEMORY_WIRE_PROFILE_ID_V2, preAttached), { meta: {} }));
    noSessionBinding(await refused(hopDefinition(brandedActivation(async () => true), MEMORY_WIRE_PROFILE_ID, preAttached), { meta: { [H2A_SESSION_META_KEY]: vector } }));
    // Success attaches the freshly built binding, never the pre-attached value.
    const replaced = await refused(hopDefinition(brandedActivation(async () => true), MEMORY_WIRE_PROFILE_ID_V2, preAttached), { meta: { [H2A_SESSION_META_KEY]: vector } });
    expect(replaced.memory!.binding.session_binding).toEqual({
      tenant_id: 'tenant:v-session', workspace_id: 'workspace:v-session',
      derived_worktree_id: vector.derivedWorktreeId, session_pseudo_id: vector.sessionPseudoId,
      reader_is_local: false, reader_content_authorized: false,
    });
  });

  it('R3-1: a refusal strips the member, not the value: a binding set to undefined or inherited from a prototype is absent after a refusal, and with no activation the hop owns the member not at all', async () => {
    const vector = await loadVector();
    const preAttached: SessionContextBindingV1 = {
      tenant_id: 'tenant:v-session', workspace_id: 'workspace:v-session',
      derived_worktree_id: `wt:${'9'.repeat(64)}`, session_pseudo_id: 'session:pre-attached',
      reader_is_local: true, reader_content_authorized: true,
    };
    type MemoryBinding = NonNullable<StpConnectorContext['memory']>['binding'];
    // The two member shapes a value check misses: an own member explicitly set
    // to `undefined` (present, and the closed-record validation fails it) and
    // a member inherited from a prototype (present under `in`, invisible to
    // own-key validation). Both are present, and neither may survive a refusal.
    const ownUndefined: MemoryBinding = { ...hopContext().memory!.binding, session_binding: undefined };
    const inherited: MemoryBinding = Object.assign(Object.create({ session_binding: preAttached }), hopContext().memory!.binding);
    expect('session_binding' in ownUndefined).toBe(true);
    expect('session_binding' in inherited).toBe(true);
    const over = (binding: MemoryBinding, activation?: EngramMemoryTransportDefinition['sessionBinding']): EngramMemoryTransportDefinition => ({
      resolveContext: async () => {
        const ctx = hopContext(MEMORY_WIRE_PROFILE_ID_V2);
        return { ...ctx, memory: { ...ctx.memory!, binding } };
      },
      limits: TRANSPORT_LIMITS,
      formatFailure: () => ({ isError: true, content: [{ type: 'text', text: 'Memory tool invocation refused' }] }),
      ...(activation === undefined ? {} : { sessionBinding: activation }),
    });
    const admit = brandedActivation(async () => true);
    const refuse = brandedActivation(async () => false);
    const absent = (captured: readonly StpConnectorContext[]): void => {
      expect('session_binding' in captured[0]!.memory!.binding).toBe(false);
    };
    // An ownership refusal and a no-carrier refusal each leave no member,
    // whatever shape it arrived in (R3-1).
    absent((await hopTransport(over(ownUndefined, refuse), { meta: { [H2A_SESSION_META_KEY]: vector } })).captured);
    absent((await hopTransport(over(inherited, refuse), { meta: { [H2A_SESSION_META_KEY]: vector } })).captured);
    absent((await hopTransport(over(ownUndefined, admit), { meta: {} })).captured);
    absent((await hopTransport(over(inherited, admit), { meta: {} })).captured);
    // Success attaches the freshly built binding over both shapes, never the
    // pre-existing member.
    for (const binding of [ownUndefined, inherited]) {
      const built = (await hopTransport(over(binding, admit), { meta: { [H2A_SESSION_META_KEY]: vector } })).captured[0]!;
      expect(built.memory!.binding.session_binding).toEqual({
        tenant_id: 'tenant:v-session', workspace_id: 'workspace:v-session',
        derived_worktree_id: vector.derivedWorktreeId, session_pseudo_id: vector.sessionPseudoId,
        reader_is_local: false, reader_content_authorized: false,
      });
    }
    // With no activation the hop owns the member not at all: it attaches
    // nothing, consults no ownership, and a pre-attached binding rides through
    // unchanged — the exact pre-row-26 behavior the activation alone changes.
    const untouched = await hopTransport(hopDefinition(undefined, MEMORY_WIRE_PROFILE_ID_V2, preAttached),
      { meta: { [H2A_SESSION_META_KEY]: vector } });
    expect(untouched.captured[0]!.memory!.binding.session_binding).toBe(preAttached);
  });

  it('N3: the ownership check is bound to the authenticated caller: it receives the session, the principal and the membership identity, and a caller it does not admit attaches nothing', async () => {
    const vector = await loadVector();
    const seen: EngramMemorySessionOwnershipCheckV1[] = [];
    // The check decides from what it receives about the caller this hop
    // verified: nothing reaches it by closure (N3).
    const admitted = await hopTransport(hopDefinition(brandedActivation(async (check) => {
      seen.push(check);
      return check.session.sessionPseudoId === vector.sessionPseudoId
        && check.principalRef === 'user-sj7c'
        && check.identity.tenantId === 'tenant:v-session'
        && check.identity.workspaceId === 'workspace:v-session';
    })), { meta: { [H2A_SESSION_META_KEY]: vector } });
    expect(seen).toEqual([{
      session: { sessionPseudoId: vector.sessionPseudoId, derivedWorktreeId: vector.derivedWorktreeId },
      principalRef: 'user-sj7c',
      identity: { tenantId: 'tenant:v-session', workspaceId: 'workspace:v-session' },
    }]);
    expect(admitted.captured[0]!.memory!.binding.session_binding?.session_pseudo_id).toBe(vector.sessionPseudoId);
    // The same seam admitting only another principal: the decision is about
    // the caller, and a caller it does not admit attaches nothing.
    const foreign = await hopTransport(hopDefinition(brandedActivation(
      async (check) => check.principalRef === 'user:elsewhere',
    )), { meta: { [H2A_SESSION_META_KEY]: vector } });
    expect(foreign.result.isError).not.toBe(true);
    expect(foreign.captured[0]!.memory!.binding.session_binding).toBeUndefined();
  });

  it('B1: the production activation fails closed without the session-entries reader, and a reader it takes owns the ownership decision', async () => {
    const vector = await loadVector();
    type ActivationInput = Parameters<typeof createEngramMemorySessionBindingActivation>[0];
    // The row 27b session-db entries reader does not exist at this base, and
    // the activation is an enforced dependency, not a documented hope (B1):
    // no reader, no activation — an explicit error, never a permissive one.
    expect(() => createEngramMemorySessionBindingActivation({ mandateTrustRoot: trustRoot() } as ActivationInput))
      .toThrow(/session-entries reader/);
    // A caller that hands over something that is not a reader fails the same
    // way: the guard checks what it was given, never what the type promised.
    expect(() => createEngramMemorySessionBindingActivation({ sessionEntries: {} as EngramMemorySessionEntriesReaderV1 }))
      .toThrow(/session-entries reader/);
    // With the reader the activation is the transport's production path: the
    // entry's noting caller is the authenticated principal, and the binding
    // attaches through the real hop.
    const seen: SessionCallerRefV1[] = [];
    const activation = createEngramMemorySessionBindingActivation({
      sessionEntries: {
        getSessionEntry: async (session) => {
          seen.push(session);
          return { subjectRef: 'user-sj7c' };
        },
      },
    });
    const admitted = await hopTransport(hopDefinition(activation), { meta: { [H2A_SESSION_META_KEY]: vector } });
    expect(seen).toEqual([{ sessionPseudoId: vector.sessionPseudoId, derivedWorktreeId: vector.derivedWorktreeId }]);
    expect(admitted.captured[0]!.memory!.binding.session_binding?.session_pseudo_id).toBe(vector.sessionPseudoId);
    // A reader that throws fails closed: the call proceeds and no member
    // attaches, exactly as for any ownership refusal.
    const failing = createEngramMemorySessionBindingActivation({
      sessionEntries: { getSessionEntry: async () => { throw new Error('session-db unavailable'); } },
    });
    const refused = await hopTransport(hopDefinition(failing), { meta: { [H2A_SESSION_META_KEY]: vector } });
    expect(refused.result.isError).not.toBe(true);
    expect('session_binding' in refused.captured[0]!.memory!.binding).toBe(false);
  });

  it('R4-1: the production activation fails closed on every unknown: a null factory input, no entry, a non-record entry, an empty or malformed subject or principal is never admitted', async () => {
    const vector = await loadVector();
    const session: SessionCallerRefV1 = { sessionPseudoId: vector.sessionPseudoId, derivedWorktreeId: vector.derivedWorktreeId };
    // The threat model of B1: an untyped or mis-mapped runtime adapter behind
    // the reader. An accidental equality of two unknowns (`undefined ===
    // undefined`, `'' === ''`) admits nobody — the admission is a compared
    // pair of non-empty identifiers, never whatever two gaps happen to share.
    const check = (principalRef: unknown): EngramMemorySessionOwnershipCheckV1 => ({
      session, principalRef: principalRef as string, identity: IDENTITY,
    });
    const activationOver = (returned: unknown) => createEngramMemorySessionBindingActivation({
      sessionEntries: { getSessionEntry: async () => returned } as EngramMemorySessionEntriesReaderV1,
    });
    // A null factory input is the activation's own error, never a raw TypeError.
    expect(() => createEngramMemorySessionBindingActivation(null as never)).toThrow(/session-entries reader/);
    // The admit control: the entry names the authenticated principal.
    await expect(activationOver({ subjectRef: 'user-sj7c' }).assertSessionOwnership(check('user-sj7c'))).resolves.toBe(true);
    // No entry (unknown session), a null entry and a non-record entry: false,
    // never a thrown TypeError and never an admission.
    await expect(activationOver(undefined).assertSessionOwnership(check('user-sj7c'))).resolves.toBe(false);
    await expect(activationOver(null).assertSessionOwnership(check('user-sj7c'))).resolves.toBe(false);
    await expect(activationOver('user-sj7c').assertSessionOwnership(check('user-sj7c'))).resolves.toBe(false);
    // A mis-mapped adapter: a snake_case entry and a missing principal are
    // two unknowns, and their equality admits nobody.
    await expect(activationOver({ subject_ref: 'user-sj7c' }).assertSessionOwnership(check(undefined))).resolves.toBe(false);
    // An entry that names another caller: false.
    await expect(activationOver({ subjectRef: 'user:elsewhere' }).assertSessionOwnership(check('user-sj7c'))).resolves.toBe(false);
    // Empty and whitespace identifiers on either side of the comparison: false.
    await expect(activationOver({ subjectRef: '' }).assertSessionOwnership(check(''))).resolves.toBe(false);
    await expect(activationOver({ subjectRef: ' ' }).assertSessionOwnership(check(' '))).resolves.toBe(false);
    await expect(activationOver({ subjectRef: '' }).assertSessionOwnership(check('user-sj7c'))).resolves.toBe(false);
    await expect(activationOver({ subjectRef: 'user-sj7c' }).assertSessionOwnership(check(''))).resolves.toBe(false);
    // The same refusal rides the real hop: an entry that names another caller
    // attaches no session binding, exactly as any ownership refusal.
    const refused = await hopTransport(hopDefinition(createEngramMemorySessionBindingActivation({
      sessionEntries: { getSessionEntry: async () => ({ subjectRef: 'user:elsewhere' }) },
    })), { meta: { [H2A_SESSION_META_KEY]: vector } });
    expect(refused.result.isError).not.toBe(true);
    expect('session_binding' in refused.captured[0]!.memory!.binding).toBe(false);
  });

  it('R4-2: transport registration refuses an unbranded session-binding activation literal, never a bypass of the factory', async () => {
    const vector = await loadVector();
    // A caller that supplies a bare `{ assertSessionOwnership }` bypasses the
    // fail-closed factory of R4-1; transport registration refuses to wire it
    // — only the factory's branded activation registers.
    const unbranded = { assertSessionOwnership: async () => true } as never;
    await expect(hopTransport(hopDefinition(unbranded), { meta: { [H2A_SESSION_META_KEY]: vector } }))
      .rejects.toThrow(/unbranded/);
    const branded = createEngramMemorySessionBindingActivation({
      sessionEntries: { getSessionEntry: async () => ({ subjectRef: 'user-sj7c' }) },
    });
    const admitted = await hopTransport(hopDefinition(branded), { meta: { [H2A_SESSION_META_KEY]: vector } });
    expect(admitted.result.isError).not.toBe(true);
    expect(admitted.captured[0]!.memory!.binding.session_binding?.session_pseudo_id).toBe(vector.sessionPseudoId);
  });
});

describe('session binding on the in-process call of a host', () => {
  const session: SessionContextBindingV1 = { tenant_id: IDENTITY.tenantId, workspace_id: IDENTITY.workspaceId,
    derived_worktree_id: `wt:${'1'.repeat(64)}`, session_pseudo_id: 'session:resolved', reader_is_local: false, reader_content_authorized: false };
  const call = async (context: unknown, answer: unknown = { ok: true, output: {} }, scope = IDENTITY as { tenantId: string; workspaceId: string }) => {
    const captured: { readonly ctx: StpConnectorContext; readonly options: unknown; readonly signal: unknown }[] = [];
    const { signal } = new AbortController();
    const builtin = { runtime: () => ({ server: {
      callTool: async (_tool: string, _args: unknown, ctx: StpConnectorContext, options: unknown, given: unknown) => {
        captured.push({ ctx, options, signal: given });
        return { isError: false, content: [], structuredContent: answer };
      } } }) } as unknown as EngramMemoryBuiltin;
    const result = await callEngramMemoryTool(builtin, { tool: 'engram_memory_search', args: {}, scope, session, signal, resolveContext: async () => context });
    expect(captured.map((item) => item.signal)).toEqual([signal]);
    return { result, binding: captured[0]!.ctx.memory!.binding, options: captured[0]!.options };
  };

  it('should attach the resolved session on the v2 profile only, and never keep one that arrived pre-attached', async () => {
    const preAttached = { ...session, session_pseudo_id: 'session:pre-attached', reader_is_local: true };
    const v2 = await call(hopContext(MEMORY_WIRE_PROFILE_ID_V2, preAttached));
    expect(v2).toMatchObject({ result: { ok: true, output: {} }, options: { idempotencyKey: undefined, elicitationRef: undefined } });
    expect(v2.binding.session_binding).toEqual(session);
    for (const profile of [MEMORY_WIRE_PROFILE_ID, undefined]) {
      expect('session_binding' in (await call(hopContext(profile, preAttached))).binding).toBe(false);
    }
  });

  it('should refuse a context that is missing or names another scope, and an answer that is not the published envelope', async () => {
    const ctx = hopContext(MEMORY_WIRE_PROFILE_ID_V2);
    await expect(call(undefined)).rejects.toThrow();
    await expect(call({ ...ctx, memory: undefined })).rejects.toThrow(/another scope/);
    await expect(call(ctx, undefined, { ...IDENTITY, tenantId: 'tenant:elsewhere' })).rejects.toThrow(/another scope/);
    await expect(call(ctx, undefined, { ...IDENTITY, workspaceId: 'workspace:elsewhere' })).rejects.toThrow(/another scope/);
    for (const answer of [null, 'text', {}]) await expect(call(ctx, answer)).rejects.toThrow(/published envelope/);
  });
});
