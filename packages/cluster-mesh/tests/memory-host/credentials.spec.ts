import { describe, expect, it } from 'vitest';
import { CLIENT_RIGHTS, issueMandate, mintToken, ownerSpiffeId, ownerTrustBundle, workspaceTrustRoot } from '../../src/memory-host/credentials.js';
import { findTokenOwner, tokenDigest, type EnrolledWorkspaceV1, type EnrolmentRegistryV1 } from '../../src/memory-host/registry.js';
import { verifyH2AMandateCarrier } from '../../src/runtime/h2a-mandate-verifier.js';

const issue = (cli: string) => issueMandate({ instance: `memory:${cli}`, role: 'CONDUCTOR', workspaceId: 'demo-1', rights: CLIENT_RIGHTS,
  issuedAt: '2026-12-22T14:00:00.000Z', expiresAt: '2027-03-22T14:00:00.000Z' });
const now = '2026-12-23T00:00:00.000Z';
const trusting = (keys: ReturnType<typeof issue>['key'][], revoked: string[] = []) => workspaceTrustRoot(() => ({ trust: { bundle: ownerTrustBundle(keys),
  revocations: revoked.map((kid) => ({ spiffe_id: ownerSpiffeId(), kid, revocation_epoch: 1 })) } }) as unknown as EnrolledWorkspaceV1);

describe('identity of a CLI', () => {
  it('should issue a mandate the existing verifier accepts, with the right to record and to recall', async () => {
    const { carrier, key } = issue('claude');
    expect(await verifyH2AMandateCarrier(carrier, trusting([key]), { now })).toMatchObject({ ok: true, mandate: { instance: 'memory:claude',
      role: 'CONDUCTOR', scope: 'demo-1', rights: ['memory:capture', 'memory:context:assemble'], expiresAt: '2027-03-22T14:00:00.000Z' } });
  });

  it('should revoke one mandate without touching another, and refuse an unknown, expired or altered one', async () => {
    const [claude, agy] = [issue('claude'), issue('agy')];
    const root = trusting([claude.key, agy.key], [agy.key.kid]);
    expect(await verifyH2AMandateCarrier(agy.carrier, root, { now })).toMatchObject({ ok: false, code: 'KEY_REVOKED' });
    expect(await verifyH2AMandateCarrier(claude.carrier, root, { now })).toMatchObject({ ok: true });
    expect(await verifyH2AMandateCarrier(claude.carrier, trusting([agy.key]), { now })).toMatchObject({ ok: false, code: 'SIGNATURE_INVALID' });
    expect(await verifyH2AMandateCarrier(claude.carrier, workspaceTrustRoot(() => undefined), { now })).toMatchObject({ ok: false });
    expect(await verifyH2AMandateCarrier(claude.carrier, root, { now: '2027-03-22T14:00:00.000Z' })).toMatchObject({ ok: false, code: 'MANDATE_EXPIRED' });
    const altered = JSON.parse(JSON.stringify(claude.carrier)) as { wireEnvelope: { body: { scope: string } } };
    altered.wireEnvelope.body.scope = 'other';
    expect(await verifyH2AMandateCarrier(altered, root, { now })).toMatchObject({ ok: false, code: 'INVALID_DIGEST' });
  });

  it('should return the public half of the key only', () => {
    expect(JSON.stringify(issue('claude'))).not.toMatch(/PRIVATE|privateKey|"d":/);
  });

  it('should find the one owner of a token, and nobody for another text', () => {
    const [a, b] = [mintToken(), mintToken()];
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const registry = { workspaces: [{ workspaceId: 'demo-1', clients: [{ cli: 'claude', tokenSha256: tokenDigest(a) }, { cli: 'agy', tokenSha256: tokenDigest(b) }] }] } as unknown as EnrolmentRegistryV1;
    expect(findTokenOwner(registry, b)?.client.cli).toBe('agy');
    for (const other of ['', `${a} `, mintToken(), tokenDigest(a)]) expect(findTokenOwner(registry, other)).toBeUndefined();
  });
});
