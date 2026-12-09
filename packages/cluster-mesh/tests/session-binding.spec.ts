// Row 26 (SJ-7c, SJ §2.6): the session binding at the hop. One builder of
// SessionContextBindingV1 serves both transports; it is built from verified
// facts only (SJ:246): the row 20 mandate verification, the memory identity,
// and the session carrier. V-session, the golden carrier value below, is
// written by row 54 in h2a; these bytes are what the two rows share.
import { createHash, createPrivateKey, createPublicKey, sign, type KeyObject } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import type { SessionContextBindingV1 } from '@sentropic/mcp-platform/memory';
import { canonicalizeMemoryJcs } from '../src/engram-memory/codec.js';
import { h2aNhiSpiffeId, type H2ANhiTrustBundleV1 } from '../src/nhi.js';
import {
  createInMemoryH2AMandateTrustRoot, verifyH2AMandateCarrier,
} from '../src/runtime/h2a-mandate-verifier.js';
import {
  buildSessionContextBinding, H2A_SESSION_META_KEY, type SessionBindingInputV1,
} from '../src/memory/session-binding.js';

const VECTOR_URL = new URL('./fixtures/h2a-session-carrier.vector.json', import.meta.url);
/** Recorded SHA-256 of V-session (plan10 vector rule): a change is a new file name, never an edit in place. */
const V_SESSION_SHA256 = 'b8f7c9f3e70088871998c70cdddf840fe8c06918f855b3af6228e1c739f60741';
const TRUST_DOMAIN = 'sj7c-binding.test';
/** Fixed clock, as the V-mandate vector: no case reads the wall clock. */
const NOW = '2026-12-02T00:00:00.000Z';
const CREATED_AT = '2026-12-01T00:00:00.000Z';
const IDENTITY = { tenantId: 'tenant:v-session', workspaceId: 'workspace:v-session' } as const;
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
const mandateCarrier = (name: string, rights: readonly string[], expiresAt = '2099-01-01T00:00:00.000Z') => {
  const view = {
    protocol: 'sentropic.h2a', version: '0.1', id: `envelope:${name}`, type: 'event',
    actor: { instance: 'sj7c:principal', role: 'PRINCIPAL', scope: 'workspace:v-session' }, artifactKind: 'MANDATE',
    body: {
      kind: 'MANDATE', id: `mandate:${name}`, instance: 'sj7c:agent', role: 'AGENTS',
      scope: 'workspace:v-session', rights, expiresAt,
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
      mandate: verification,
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

  it('t2: a memory identity and no mandate gives a binding with neither role_ref nor mandate_digest', async () => {
    const vector = await loadVector();
    const built = binding({ call: mcpCall({ [H2A_SESSION_META_KEY]: vector }), identity: IDENTITY });
    expect(built.tenant_id).toBe('tenant:v-session');
    expect(built.workspace_id).toBe('workspace:v-session');
    expect(built.derived_worktree_id).toBe(vector.derivedWorktreeId);
    expect(built.session_pseudo_id).toBe(vector.sessionPseudoId);
    expect('role_ref' in built).toBe(false);
    expect('mandate_digest' in built).toBe(false);
  });

  it('t3: no memory identity, or a mandate that fails a check or lacks the right, gives no binding', async () => {
    const vector = await loadVector();
    const carrier = { [H2A_SESSION_META_KEY]: vector };
    const withRight = await verify(mandateCarrier('context', ['memory:read', 'memory:context:assemble']));
    if (!withRight.ok) throw new Error('expected the mandate to verify');
    // No memory identity (D18): no binding, mandate or not.
    expect(buildSessionContextBinding({ call: mcpCall(carrier), mandate: withRight })).toBeUndefined();
    // A mandate that fails a check (expired) is not an absent mandate: no binding.
    const expired = await verify(mandateCarrier('expired', ['memory:context:assemble'], '2026-01-01T00:00:00.000Z'));
    expect(expired.ok).toBe(false);
    if (expired.ok) throw new Error('expected the expired mandate to be refused');
    expect(buildSessionContextBinding({ call: mcpCall(carrier), identity: IDENTITY, mandate: expired })).toBeUndefined();
    // A verified mandate without the right: no binding.
    const noRight = await verify(mandateCarrier('read-only', ['memory:read']));
    if (!noRight.ok) throw new Error('expected the mandate to verify');
    expect(buildSessionContextBinding({ call: mcpCall(carrier), identity: IDENTITY, mandate: noRight })).toBeUndefined();
  });

  // PD-21 (plan10:369): t4 needs a record, in cluster-mesh, of which caller noted a
  // session, and SJ:246 excludes the engram journal as its source. That record is
  // expected in the neutral session-db of chat-mesh B1 and B2 and is absent at this
  // base: the session-db storage module id exists with no assets and no noting-caller
  // store, and chat-core/chat-server carry no sessionPseudoId. The case moves to row
  // 40, which waits for chat-mesh through row 28; it is not dropped and no store is
  // invented here.
  it.todo('t4: a session noted by another caller gives no binding');

  it('t5: the worktree and the session come from the session carrier or from the envelope, and a tool argument that names them is ignored', async () => {
    // The golden vector: the committed bytes are the canonical JCS form of the one
    // `params._meta['sentropic.h2a.session']` value, and the digest is pinned.
    const raw = await readFile(VECTOR_URL, 'utf8');
    expect(sha256Hex(raw)).toBe(V_SESSION_SHA256);
    const vector = JSON.parse(raw) as { sessionPseudoId: string; derivedWorktreeId: string };
    expect(`${canonicalizeMemoryJcs(vector)}\n`).toBe(raw);
    // A tool argument that names the worktree or the session, in every spelling a model might try.
    const decoyArguments = {
      derived_worktree_id: `wt:${'0'.repeat(64)}`, session_pseudo_id: 'session:decoy',
      derivedWorktreeId: 'wt:decoy', sessionPseudoId: 'session:decoy',
      worktree: 'wt:decoy', session: 'session:decoy',
    };
    const onMcp = binding({ call: mcpCall({ [H2A_SESSION_META_KEY]: vector }, decoyArguments), identity: IDENTITY });
    expect(onMcp.derived_worktree_id).toBe(vector.derivedWorktreeId);
    expect(onMcp.session_pseudo_id).toBe(vector.sessionPseudoId);
    // On the journal call the same two values are envelope members (S1:330, S1:333).
    const onJournal = binding({
      call: { transport: 'journal', envelope: { sessionPseudoId: vector.sessionPseudoId, derivedWorktreeId: vector.derivedWorktreeId } },
      identity: IDENTITY,
    });
    expect(onJournal.derived_worktree_id).toBe(vector.derivedWorktreeId);
    expect(onJournal.session_pseudo_id).toBe(vector.sessionPseudoId);
    // No carrier on the MCP call: the worktree and the session have no other source.
    expect(buildSessionContextBinding({ call: mcpCall({}, decoyArguments), identity: IDENTITY })).toBeUndefined();
  });

  it('t6: one builder serves both transports, it builds with the journal off, and with no receipt the reader facts are the closed defaults', async () => {
    const vector = await loadVector();
    const mcp = { transport: 'mcp' as const, meta: { [H2A_SESSION_META_KEY]: vector }, toolArguments: {} };
    const journal = { transport: 'journal' as const, envelope: { sessionPseudoId: vector.sessionPseudoId, derivedWorktreeId: vector.derivedWorktreeId } };
    // One builder serves both transports: the same facts give the same binding.
    const onMcp = binding({ call: mcp, identity: IDENTITY, journalEnabled: false });
    expect(binding({ call: journal, identity: IDENTITY, journalEnabled: false })).toEqual(onMcp);
    // With the journal off it still builds: the journal state never gates the build (SJ:246).
    expect(binding({ call: mcp, identity: IDENTITY, journalEnabled: true })).toEqual(onMcp);
    expect(binding({ call: mcp, identity: IDENTITY })).toEqual(onMcp);
    // With no receipt the reader facts are the closed defaults (SJ:262): the reader is
    // external and not authorized, and no field is ever null (SJ §12).
    expect(onMcp.reader_is_local).toBe(false);
    expect(onMcp.reader_content_authorized).toBe(false);
    expect('reader_model_ref' in onMcp).toBe(false);
    expect('content_policy_digest' in onMcp).toBe(false);
  });
});
