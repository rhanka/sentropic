import { generateKeyPairSync, sign as edSign } from 'node:crypto';
import { expect, it } from 'vitest';
import { jcsCanonicalize } from '../../../../packages/cluster-mesh/src/sessions/relay-wire';
import { buildTrunkReady, rawEd25519PublicKey, trunkEd25519Fingerprint } from '../../../../packages/cluster-mesh/src/trunk/handshake';
import type { TrunkLinkOwner } from '../../../../packages/cluster-mesh/src/trunk/link';
import { buildTrunkAuthorityImage } from '../../../../packages/cluster-mesh/src/trunk/state-sync';
import { createTrunkBinding, type TrunkBinding } from '../../../src/services/cluster-mesh/trunk-binding';
const SCOPE = { meshId: 'mesh-1', tenantId: 'tenant-1', enrolmentRef: 'ref-1' };
const NONCE = 'AAAAAAAAAAAAAAAAAAAAAA', STAMP = '2026-12-11T00:00:00.000Z', ENDPOINT = 'wss://remote.example/trunk/v1';
const enrolled = generateKeyPairSync('ed25519');
const live = (pair = enrolled) => ({ ...SCOPE, status: 'live', hardExpiresAt: '2999-01-01T00:00:00.000Z',
  instances: [{ instanceId: 'instance-1', instancePublicKey: Buffer.from(rawEd25519PublicKey(pair.publicKey)).toString('base64'), status: 'live' }] }) as never;
const withoutS = ({ s: _ignored, ...rest }: Record<string, unknown>) => rest, ok = expect.objectContaining({ ok: true });
const defer = () => { let resolve!: (value: unknown) => void; return { promise: new Promise<unknown>((r) => { resolve = r; }), resolve }; };
const activate = (link: TrunkLinkOwner): void => {
  const cap = link.issueCapability({ purpose: 'lifecycle', direction: 'app-to-node' });
  const out = (r: Record<string, unknown>) => expect(link.dispatchOutbound(cap, r).ok).toBe(true), inn = (r: Record<string, unknown>) => expect(link.dispatchInbound(link.transport(), r).ok).toBe(true);
  const ch = { nonce: NONCE, meshId: SCOPE.meshId, endpoint: ENDPOINT, tenantId: SCOPE.tenantId, serverTime: STAMP };
  const ready = buildTrunkReady({ linkGeneration: 1, serverTime: STAMP, bindNonce: NONCE, syncGeneration: 1, stepUpRequired: false, linkAuthExpiresAt: '2026-12-11T01:00:00.000Z', refreshExpiresAt: '2026-12-12T00:00:00.000Z', hardExpiresAt: '2027-03-11T00:00:00.000Z' }, 1);
  const image = buildTrunkAuthorityImage({ syncGeneration: 1, stateRevision: 1, revocations: [], grants: [], firstS: 2 });
  if (!ready.ok || !image.ok) throw new Error('fixture');
  out({ v: 1, t: 'hello', ch: 0, ...ch, protocolVersions: ['trunk/1'] });
  inn({ v: 1, t: 'auth', ch: 0, s: 0, ...ch, enrolmentRef: SCOPE.enrolmentRef, nodeId: 'node-1', protocolVersions: ['trunk/1'], clientTime: STAMP, sig: Buffer.alloc(64).toString('base64'), clientMeta: { clientVersion: '1.0.0', platform: 'linux', arch: 'x64' } });
  out(withoutS(ready.record)); for (const r of image.records) out(withoutS(r));
  inn({ v: 1, t: 'state.applied', ch: 0, s: 1, syncGeneration: 1, stateRevision: 1, imageSha256: image.imageSha256 });
  out({ v: 1, t: 'state.active', ch: 0, syncGeneration: 1, stateRevision: 1, imageSha256: image.imageSha256 });
};
const proof = (bindNonce: string, s: number, pair = enrolled): Record<string, unknown> => {
  const raw = rawEd25519PublicKey(pair.publicKey), instancePublicKey = Buffer.from(raw).toString('base64');
  const core = { ...SCOPE, endpoint: ENDPOINT, nodeId: 'node-1', instanceId: 'instance-1', instancePublicKey, bindNonce };
  return { v: 1, t: 'instance.bind', ch: 0, s, instanceId: 'instance-1', instancePublicKey, bindNonce, instanceFingerprint: trunkEd25519Fingerprint(raw), sig: edSign(null, Buffer.from(jcsCanonicalize(core), 'utf8'), pair.privateKey).toString('base64') };
};
const next = (b: TrunkBinding, s: number, pair = enrolled) => proof(b.link.instanceNonce() as string, s, pair);
const admitEv = async (b: TrunkBinding, rec: Record<string, unknown>) => { expect(await b.admit(rec)).toMatchObject({ ok: true }); return b.evidenceOf('instance-1'); };
const bindingOf = async (read: () => unknown = live) => {
  const binding = await createTrunkBinding({ attachment: SCOPE, authorizedNodes: ['node-1'], role: 'app', store: { findEnrolment: async () => read() } as never, link: { verifyAuth: () => ({ ok: true, protocolVersion: 'trunk/1', bindNonce: NONCE }), currentAuthorityRevision: () => 1 } });
  if (binding === null) throw new Error('expected a live enrolment');
  activate(binding.link); return binding;
};
const queued = (...items: unknown[]) => bindingOf(() => items.shift());
it('trunk_binding_requires_fresh_enrolled_proof_for_current_generation', async () => {
  const binding = await bindingOf();
  expect(await admitEv(binding, next(binding, 2, generateKeyPairSync('ed25519')))).toBeNull();
  const consumed = binding.link.instanceNonce() as string, evidence = await admitEv(binding, proof(consumed, 3));
  expect(evidence).toMatchObject({ generation: 1, instanceId: 'instance-1', enrolmentRef: 'ref-1' });
  expect([binding.authorizes(evidence), binding.authorizes(evidence ? { ...evidence } : null)]).toEqual([true, false]);
  const peer = await bindingOf(), peerEv = await admitEv(peer, next(peer, 2));
  expect([peer.authorizes(peerEv), peer.authorizes(evidence), binding.authorizes(peerEv)]).toEqual([true, false, false]);
  expect([await binding.admit(next(binding, 4)), binding.authorizes(evidence)]).toEqual([ok, false]);
  expect([await binding.admit(proof(consumed, 5)), binding.link.instanceStatus('instance-1'), binding.evidenceOf('instance-1')]).toEqual([ok, 'refused', null]);
  const current = await admitEv(binding, next(binding, 6));
  expect(binding.authorizes(current)).toBe(true);
  binding.link.beginGeneration(2, binding.link.lifecycleToken());
  expect([binding.evidenceOf('instance-1'), binding.authorizes(current)]).toEqual([null, false]);
});
it('drift, disconnect and late completion invalidate evidence', async () => {
  expect(await createTrunkBinding({ attachment: SCOPE, authorizedNodes: ['node-1'], role: 'app', store: { findEnrolment: async () => null } })).toBeNull();
  const moved = await queued(live(), live(generateKeyPairSync('ed25519')));
  expect(await admitEv(moved, next(moved, 2))).toBeNull();
  const open = await bindingOf(), bound = await admitEv(open, next(open, 2));
  expect(open.authorizes(bound)).toBe(true);
  open.close('disconnected');
  expect([open.evidenceOf('instance-1'), open.authorizes(bound)]).toEqual([null, false]);
  const racing = await bindingOf(), late = racing.admit(next(racing, 2));
  racing.close('disconnected');
  expect([await late, racing.evidenceOf('instance-1')]).toEqual([ok, null]);
});
it('replacement evicts previous evidence before revalidation completes', async () => {
  const gate = defer(), binding = await queued(live(), live(), gate.promise), first = await admitEv(binding, next(binding, 2));
  expect(binding.authorizes(first)).toBe(true);
  const replacing = binding.admit(next(binding, 3));
  expect([binding.evidenceOf('instance-1'), binding.authorizes(first)]).toEqual([null, false]);
  gate.resolve(live());
  expect([await replacing, binding.authorizes(first), binding.authorizes(binding.evidenceOf('instance-1'))]).toEqual([ok, false, true]);
});
it('obsolete failure after newer success preserves evidence and fresh admission', async () => {
  const g1 = defer(), b1 = await queued(live(), g1.promise, live(), live()), a1 = b1.admit(next(b1, 2));
  const evB1 = await admitEv(b1, next(b1, 3));
  expect(b1.authorizes(evB1)).toBe(true);
  g1.resolve(null);
  expect([await a1, b1.authorizes(evB1), b1.authorizes(await admitEv(b1, next(b1, 4)))]).toEqual([ok, true, true]);
});
it('obsolete check before newer success preserves admission regardless of verdict', async () => {
  const g2A = defer(), g2B = defer(), b2 = await queued(live(), g2A.promise, g2B.promise, live());
  const a2 = b2.admit(next(b2, 2)), b2p = b2.admit(next(b2, 3));
  g2A.resolve(null);
  expect([await a2, b2.evidenceOf('instance-1')]).toEqual([ok, null]);
  g2B.resolve(live());
  expect([await b2p, b2.authorizes(b2.evidenceOf('instance-1')), b2.authorizes(await admitEv(b2, next(b2, 4)))]).toEqual([ok, true, true]);
  const g3A = defer(), g3B = defer(), b3 = await queued(live(), g3A.promise, g3B.promise);
  const a3 = b3.admit(next(b3, 2)), b3p = b3.admit(next(b3, 3));
  g3A.resolve(live());
  expect([await a3, b3.evidenceOf('instance-1')]).toEqual([ok, null]);
  g3B.resolve(live());
  expect([await b3p, b3.authorizes(b3.evidenceOf('instance-1'))]).toEqual([ok, true]);
});
