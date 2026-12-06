// Row 20 (6A-S1b): V-mandate golden vector and the H2AEnvelope<H2AMandate> verifier.
// The builder below is independent of the production code: it mirrors h2a
// `canonical.ts` (sorted-key JSON, the RFC 8785 bytes for this ASCII-only
// vector) and signs with node:crypto Ed25519 from documented test seeds.
import { createHash, createPrivateKey, createPublicKey, sign, type KeyObject } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import {
  createInMemoryH2AMandateTrustRoot, readH2AMandateCarrier, verifyH2AMandateCarrier, type H2AMandateTrustRootPort,
} from '../../src/runtime/h2a-mandate-verifier.js';
import { canonicalizeMemoryJcs } from '../../src/engram-memory/codec.js';

const VECTOR_URL = new URL('../fixtures/h2a-mandate.vector.json', import.meta.url);
/** Recorded SHA-256 of V-mandate (plan10 vector rule): a change is a new file name, never an edit in place. */
const V_MANDATE_SHA256 = 'e220d7e09a1f60362a4718e4b37f262fcd9c9099942b5bdbacb311e94f00e498';
const TRUST_DOMAIN = 'v-mandate.test';
const CREATED_AT = '2026-12-01T00:00:00.000Z';
const SCOPE = 'workspace:v-mandate';
const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
};
const sha256Hex = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const spiffeId = (instance: string): string => `spiffe://${TRUST_DOMAIN}/${instance.split(':').join('.').split('~').join('--')}`;

const keys = new Map<string, { privateKey: KeyObject; pem: string; kid: string }>();
const key = (instance: string) => {
  const known = keys.get(instance);
  if (known) return known;
  const seed = createHash('sha256').update(`sentropic V-mandate test seed/${instance}`, 'utf8').digest();
  const privateKey = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]), format: 'der', type: 'pkcs8' });
  const pem = createPublicKey(privateKey).export({ type: 'spki', format: 'pem' }).toString();
  // h2a nhiKeyFingerprint: computeHash(pem).slice(0, 12).
  const entry = { privateKey, pem, kid: `sha256:${sha256Hex(JSON.stringify(pem))}`.slice(0, 12) };
  keys.set(instance, entry);
  return entry;
};

type Issuer = { instance: string; role: string };
const carrier = (name: string, issuer: Issuer, signers: readonly string[], authorityId?: string) => {
  const wireEnvelope: Record<string, unknown> = {
    protocol: 'sentropic.h2a', version: '0.1', id: `envelope:${name}`, type: 'event',
    actor: { instance: issuer.instance, role: issuer.role, scope: SCOPE }, artifactKind: 'MANDATE',
    body: {
      kind: 'MANDATE', id: `mandate:${name}`, instance: issuer.role === 'AGENTS' || issuer.role === 'MANDATAIRE' ? issuer.instance : 'vector:worker',
      role: 'AGENTS', scope: SCOPE, rights: ['memory:read', 'memory:capture', 'memory:context:assemble'],
      ...(authorityId ? { authorityId } : {}), expiresAt: '2099-01-01T00:00:00.000Z',
    },
    createdAt: CREATED_AT,
  };
  const view = canonical(wireEnvelope);
  wireEnvelope.signatures = signers.map((by) => ({ by, alg: 'ed25519', value: sign(null, Buffer.from(view, 'utf8'), key(by).privateKey).toString('base64') }));
  return { wireEnvelope, envelopeDigest: `sha256:${sha256Hex(view)}` };
};
const header = (value: unknown): string => Buffer.from(canonical(value), 'utf8').toString('base64url');
/** U+00E9: one code point in NFC, "e" + U+0301 in NFD. */
const E_ACUTE = '\u00e9';
/** `ws:café`, signed in NFC. */
const SIGNED_SCOPE = `ws:caf${E_ACUTE}`;
/** The same scope respelled in NFD: identical characters to a reader, different bytes on the wire. */
const NFD_SCOPE = SIGNED_SCOPE.normalize('NFD');
/** Re-sign an envelope view with the documented test seeds; the digest covers the same view. */
const resign = (view: Record<string, unknown>, signatures: { by: string; alg: string }[]) => {
  const bytes = canonical(view);
  return {
    wireEnvelope: { ...view, signatures: signatures.map(({ by, alg }) => ({ by, alg, value: sign(null, Buffer.from(bytes, 'utf8'), key(by).privateKey).toString('base64') })) },
    envelopeDigest: `sha256:${sha256Hex(bytes)}` as const,
  };
};
/** A carrier over `ws:café` in NFC, so its JCS bytes depend on the spelling of the scope. */
const signedCarrier = (name: string) => {
  const { wireEnvelope } = carrier(name, { instance: 'vector:principal', role: 'PRINCIPAL' }, ['vector:principal'], 'authority:v-mandate-instance');
  const { signatures, ...view } = wireEnvelope as Record<string, unknown> & { signatures: { by: string; alg: string }[] };
  return resign({ ...view, actor: { ...(view.actor as Record<string, unknown>), scope: SIGNED_SCOPE }, body: { ...(view.body as Record<string, unknown>), scope: SIGNED_SCOPE } }, signatures);
};
/** Substitute the NFD spelling into a signed carrier: the digest and the signatures stay untouched. */
const nfdScope = (signed: ReturnType<typeof signedCarrier>) => {
  const copy = structuredClone(signed) as { wireEnvelope: { actor: Record<string, unknown>; body: Record<string, unknown> } };
  copy.wireEnvelope.actor.scope = NFD_SCOPE;
  copy.wireEnvelope.body.scope = NFD_SCOPE;
  return copy;
};
const QUORUM = ['vector:executif-a', 'vector:executif-b', 'vector:executif-c'];
const SIGNING_INSTANCES = ['vector:principal', ...QUORUM, 'vector:agent', 'vector:mandataire', 'vector:principal-revoked'];

const buildMandateVector = () => {
  const instance = carrier('instance', { instance: 'vector:principal', role: 'PRINCIPAL' }, ['vector:principal'], 'authority:v-mandate-instance');
  const quorum = carrier('quorum', { instance: 'vector:executif-a', role: 'EXECUTIF' }, QUORUM.slice(0, 2), 'authority:v-mandate-quorum');
  return {
    vector: 'V-mandate', version: 1,
    profile: {
      protocol: 'sentropic.h2a', version: '0.1', canonicalization: 'RFC 8785 JCS over NFC strings, UTF-8 bytes',
      digest: 'sha256:<hex> of the JCS bytes of the envelope without signatures', signature: 'ed25519, standard base64',
      publicKey: 'SPKI PEM (H2ANhiTrustBundleKey.h2a_public_key_pem)', metaKey: 'sentropic.h2a.mandate',
      header: 'X-Sentropic-H2A-Mandate = base64url of the JCS bytes of the _meta value',
      seed: 'sha256(utf8("sentropic V-mandate test seed/" + instance)) is the Ed25519 private seed (test keys only)',
    },
    trustDomain: TRUST_DOMAIN, verifiedAt: '2026-12-02T00:00:00.000Z',
    bundles: SIGNING_INSTANCES.map((name) => ({
      spiffe_id: spiffeId(name), trust_domain: TRUST_DOMAIN,
      keys: [{ kid: key(name).kid, kty: 'OKP', h2a_public_key_pem: key(name).pem, h2a_use: 'h2a-envelope-signing' }],
    })),
    authorities: [
      { kind: 'AUTHORITY', id: 'authority:v-mandate-instance', authorityKind: 'instance', members: ['vector:principal'] },
      { kind: 'AUTHORITY', id: 'authority:v-mandate-quorum', authorityKind: 'quorum', members: QUORUM, threshold: 2 },
    ],
    revocations: [{ spiffe_id: spiffeId('vector:principal-revoked'), kid: key('vector:principal-revoked').kid, revocation_epoch: 1 }],
    cases: [
      { name: 'instance-authority', meta: instance, expect: { ok: true, signers: ['vector:principal'] } },
      { name: 'quorum-authority', meta: quorum, expect: { ok: true, signers: QUORUM.slice(0, 2) } },
      { name: 'header-equals-meta', meta: instance, header: header(instance), expect: { ok: true, signers: ['vector:principal'] } },
      { name: 'agents-self-signed', meta: carrier('agents', { instance: 'vector:agent', role: 'AGENTS' }, ['vector:agent']), expect: { ok: false, code: 'ISSUER_ROLE_FORBIDDEN' } },
      { name: 'mandataire-self-signed', meta: carrier('mandataire', { instance: 'vector:mandataire', role: 'MANDATAIRE' }, ['vector:mandataire']), expect: { ok: false, code: 'ISSUER_ROLE_FORBIDDEN' } },
      { name: 'revoked-kid', meta: carrier('revoked', { instance: 'vector:principal-revoked', role: 'PRINCIPAL' }, ['vector:principal-revoked']), expect: { ok: false, code: 'KEY_REVOKED' } },
      { name: 'header-differs-from-meta', meta: instance, header: header(quorum), expect: { ok: false, code: 'INVALID_DIGEST' } },
    ],
  };
};

describe('V-mandate golden vector', () => {
  it('the committed vector is the exact output of node:crypto Ed25519 over RFC 8785 bytes from the test seeds', async () => {
    const expected = `${JSON.stringify(buildMandateVector())}\n`;
    const actual = await readFile(VECTOR_URL, 'utf8').catch(() => '');
    if (actual !== expected) console.log(`V_MANDATE_B64:${Buffer.from(expected, 'utf8').toString('base64')}`);
    expect(actual).toBe(expected);
    expect(createHash('sha256').update(actual, 'utf8').digest('hex')).toBe(V_MANDATE_SHA256);
  });
});

type VectorCase = { name: string; meta: unknown; header?: string; expect: Record<string, unknown> };
const loadVector = async () => JSON.parse(await readFile(VECTOR_URL, 'utf8')) as ReturnType<typeof buildMandateVector> & { cases: VectorCase[] };
const vectorTrustRoot = (vector: Awaited<ReturnType<typeof loadVector>>) => createInMemoryH2AMandateTrustRoot({
  trustDomain: vector.trustDomain, bundles: vector.bundles, authorities: vector.authorities, revocations: vector.revocations,
});
const outcome = async (c: Omit<VectorCase, 'expect'>, trustRoot: H2AMandateTrustRootPort, now: string) => {
  const read = readH2AMandateCarrier({ meta: c.meta, header: c.header });
  const result = read.ok ? await verifyH2AMandateCarrier(read.carrier, trustRoot, { now }) : read;
  return result.ok ? { ok: true, signers: result.signers } : { ok: false, code: result.code };
};

describe('h2a mandate verifier', () => {
  it('the shared golden vector passes for the instance and quorum authorities and fails closed on AGENTS or MANDATAIRE self-signing, on a revoked kid, and on a header that differs from _meta', async () => {
    const vector = await loadVector();
    const trustRoot = vectorTrustRoot(vector);
    const outcomes = [];
    for (const c of vector.cases) outcomes.push({ name: c.name, ...(await outcome(c, trustRoot, vector.verifiedAt)) });
    expect(outcomes).toEqual(vector.cases.map((c) => ({ name: c.name, ...c.expect })));
    expect(vector.cases.map((c) => c.name)).toEqual([
      'instance-authority', 'quorum-authority', 'header-equals-meta', 'agents-self-signed', 'mandataire-self-signed',
      'revoked-kid', 'header-differs-from-meta',
    ]);
  });
});

describe('h2a mandate verifier refusals', () => {
  it('fails closed on a forged digest or signature, an unknown authority, an unmet or duplicated quorum, expiry and a fresh revocation', async () => {
    const vector = await loadVector();
    const trustRoot = vectorTrustRoot(vector);
    const now = vector.verifiedAt;
    const exec = { instance: 'vector:executif-a', role: 'EXECUTIF' };
    const instance = vector.cases[0].meta as ReturnType<typeof carrier>;
    const forgedSignature = structuredClone(instance);
    (forgedSignature.wireEnvelope.signatures as { value: string }[])[0].value = vector.cases[1].meta
      ? ((vector.cases[1].meta as ReturnType<typeof carrier>).wireEnvelope.signatures as { value: string }[])[0].value : '';
    const cases = {
      forgedDigest: { ...instance, envelopeDigest: `sha256:${'0'.repeat(64)}` },
      forgedSignature,
      unknownAuthority: carrier('unknown', exec, ['vector:executif-a'], 'authority:missing'),
      oneOfTwo: carrier('one', exec, ['vector:executif-a'], 'authority:v-mandate-quorum'),
      duplicated: carrier('dup', exec, ['vector:executif-a', 'vector:executif-a'], 'authority:v-mandate-quorum'),
      outsider: carrier('outsider', exec, ['vector:executif-a', 'vector:principal'], 'authority:v-mandate-quorum'),
    };
    const codes = Object.fromEntries(await Promise.all(Object.entries(cases).map(async ([name, meta]) =>
      [name, await outcome({ name, meta }, trustRoot, now)] as const)));
    expect(codes).toEqual({
      forgedDigest: { ok: false, code: 'INVALID_DIGEST' }, forgedSignature: { ok: false, code: 'SIGNATURE_INVALID' },
      unknownAuthority: { ok: false, code: 'AUTHORITY_UNRESOLVED' }, oneOfTwo: { ok: false, code: 'QUORUM_NOT_MET' },
      duplicated: { ok: false, code: 'QUORUM_NOT_MET' }, outsider: { ok: false, code: 'SIGNATURE_INVALID' },
    });
    expect(await outcome({ name: 'expired', meta: instance }, trustRoot, '2099-01-01T00:00:00.000Z')).toEqual({ ok: false, code: 'MANDATE_EXPIRED' });
    const verified = await verifyH2AMandateCarrier(instance, trustRoot, { now });
    expect(verified).toMatchObject({ ok: true, authorityKind: 'instance', mandate: {
      mandateId: 'mandate:instance', instance: 'vector:worker', role: 'AGENTS', scope: SCOPE, envelopeDigest: instance.envelopeDigest,
    } });
    trustRoot.revoke(spiffeId('vector:principal'), key('vector:principal').kid, 2);
    expect(await outcome({ name: 'revoked-now', meta: instance }, trustRoot, now)).toEqual({ ok: false, code: 'KEY_REVOKED' });
  });
});

describe('h2a mandate carrier bytes', () => {
  it('refuses a carrier holding invalid UTF-8 bytes instead of decoding it with replacement characters', () => {
    const invalid = Buffer.concat([Buffer.from('{"a":"', 'utf8'), Buffer.from([0xff, 0xfe]), Buffer.from('"}', 'utf8')]);
    // Baseline: the lenient decode this replaced would have produced a string here.
    expect(invalid.toString('utf8')).not.toBe('');
    expect(invalid.toString('utf8')).toContain('\uFFFD');
    expect(readH2AMandateCarrier({ header: invalid.toString('base64url') })).toEqual({
      ok: false, code: 'INVALID_CARRIER', reason: 'header is not the base64url of JCS bytes',
    });
  });
});

describe('h2a mandate _meta carrier holds the signed bytes', () => {
  it('refuses an NFD _meta whose signature covers the NFC bytes, on the _meta-only and the header + _meta paths', async () => {
    const vector = await loadVector();
    const trustRoot = vectorTrustRoot(vector);
    const now = vector.verifiedAt;
    const nfc = signedCarrier('nfc-nfd');
    const nfd = nfdScope(nfc);
    // The substitution: same characters to a reader, different bytes, same digest and signatures.
    expect(NFD_SCOPE).not.toBe(SIGNED_SCOPE);
    expect(JSON.stringify(nfd)).not.toBe(JSON.stringify(nfc));
    expect(canonicalizeMemoryJcs(nfd)).toBe(canonicalizeMemoryJcs(nfc));
    expect(nfd.envelopeDigest).toBe(nfc.envelopeDigest);
    expect(await outcome({ name: 'nfc-meta', meta: nfc }, trustRoot, now)).toEqual({ ok: true, signers: ['vector:principal'] });
    // Control: the header path already refused the substitution before the fix.
    expect(await outcome({ name: 'nfd-header-meta', meta: nfd, header: header(nfc) }, trustRoot, now))
      .toEqual({ ok: false, code: 'INVALID_CARRIER' });
    // Fixed paths: `_meta`-only and header + `_meta` both fail closed.
    expect(await outcome({ name: 'nfd-meta', meta: nfd }, trustRoot, now)).toEqual({ ok: false, code: 'INVALID_CARRIER' });
    expect(await outcome({ name: 'nfc-header', meta: nfc, header: header(nfc) }, trustRoot, now))
      .toEqual({ ok: true, signers: ['vector:principal'] });
  });

  it('builds the verified mandate from the canonical bytes, so authorization and audit never see unverified text', async () => {
    const vector = await loadVector();
    const trustRoot = vectorTrustRoot(vector);
    // A raw body whose strings are spelled NFD: the digest and the signatures cover the NFC bytes.
    const nfd = nfdScope(signedCarrier('canonical-strings'));
    const delivered = nfd as unknown as { wireEnvelope: { actor: Record<string, unknown>; body: Record<string, unknown> } };
    const verified = await verifyH2AMandateCarrier(delivered, trustRoot, { now: vector.verifiedAt });
    // Fix (b): the mandate names the signed NFC strings, never the NFD spelling of the raw body.
    expect(verified).toMatchObject({ ok: true, mandate: { scope: SIGNED_SCOPE } });
    expect(JSON.stringify(verified)).not.toContain(NFD_SCOPE);
  });
});

// GUARD (row 20, RED 2 relabelled): no fast-llm or extraction call site exists yet; the invariant
// holds statically: cluster-mesh source imports no model-provider SDK, and the decision leaf
// is exactly the @sentropic/llm-mesh/decision namespace.
const PROVIDER_SDK = /^(openai|@anthropic-ai\/|@google\/genai|@google\/generative-ai|@mistralai\/|cohere-ai|groq-sdk|ollama)(\/|$)/;
const providerSdkImports = (source: string): string[] =>
  [...source.matchAll(/(?:\bfrom|\bimport)\s*\(?\s*['"]([^'"]+)['"]/g)].map((m) => m[1]).filter((s) => PROVIDER_SDK.test(s));
const sourceFiles = async (dir: URL): Promise<URL[]> => (await Promise.all((await readdir(dir, { withFileTypes: true }))
  .map((entry) => entry.isDirectory() ? sourceFiles(new URL(`${entry.name}/`, dir))
    : Promise.resolve(entry.name.endsWith('.ts') ? [new URL(entry.name, dir)] : [])))).flat();

describe('llm-mesh port invariant', () => {
  it('fast-llm and extraction calls route through llm-mesh only', async () => {
    expect(providerSdkImports("import OpenAI from 'openai';\nconst g = await import('@google/genai');")).toEqual(['openai', '@google/genai']);
    const files = await sourceFiles(new URL('../../src/', import.meta.url));
    expect(files.length).toBeGreaterThan(100);
    const offenders = [];
    for (const file of files) offenders.push(...providerSdkImports(await readFile(file, 'utf8')).map((s) => `${file.pathname}: ${s}`));
    expect(offenders).toEqual([]);
    const leaf = await readFile(new URL('../../src/integrations/llm-mesh/decision.ts', import.meta.url), 'utf8');
    expect([...leaf.matchAll(/^export .* from '([^']+)';$/gm)].map((m) => m[1])).toEqual(['@sentropic/llm-mesh/decision']);
  });
});
