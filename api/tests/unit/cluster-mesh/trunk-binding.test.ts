import { generateKeyPairSync, sign as edSign } from 'node:crypto';
import { expect, it } from 'vitest';
import { jcsCanonicalize } from '../../../../packages/cluster-mesh/src/sessions/relay-wire';
import { buildTrunkReady, rawEd25519PublicKey, trunkEd25519Fingerprint } from '../../../../packages/cluster-mesh/src/trunk/handshake';
import type { TrunkLinkOwner } from '../../../../packages/cluster-mesh/src/trunk/link';
import { buildTrunkAuthorityImage } from '../../../../packages/cluster-mesh/src/trunk/state-sync';
import { createTrunkBinding } from '../../../src/services/cluster-mesh/trunk-binding';

const SCOPE = { meshId: 'mesh-1', tenantId: 'tenant-1', enrolmentRef: 'ref-1' };
const NONCE = 'AAAAAAAAAAAAAAAAAAAAAA', STAMP = '2026-12-11T00:00:00.000Z', ENDPOINT = 'wss://remote.example/trunk/v1';
const enrolled = generateKeyPairSync('ed25519');
const live = (pair = enrolled) => ({
  ...SCOPE, status: 'live', hardExpiresAt: '2999-01-01T00:00:00.000Z',
  instances: [{ instanceId: 'instance-1', instancePublicKey: Buffer.from(rawEd25519PublicKey(pair.publicKey)).toString('base64'), status: 'live' }],
}) as never;
const withoutS = ({ s: _ignored, ...rest }: Record<string, unknown>) => rest;
const activate = (link: TrunkLinkOwner): void => {
  const capability = link.issueCapability({ purpose: 'lifecycle', direction: 'app-to-node' });
  const out = (record: Record<string, unknown>) => expect(link.dispatchOutbound(capability, record).ok).toBe(true);
  const inn = (record: Record<string, unknown>) => expect(link.dispatchInbound(link.transport(), record).ok).toBe(true);
  const challenge = { nonce: NONCE, meshId: SCOPE.meshId, endpoint: ENDPOINT, tenantId: SCOPE.tenantId, serverTime: STAMP };
  const ready = buildTrunkReady({ linkGeneration: 1, serverTime: STAMP, bindNonce: NONCE, syncGeneration: 1, stepUpRequired: false, linkAuthExpiresAt: '2026-12-11T01:00:00.000Z', refreshExpiresAt: '2026-12-12T00:00:00.000Z', hardExpiresAt: '2027-03-11T00:00:00.000Z' }, 1);
  const image = buildTrunkAuthorityImage({ syncGeneration: 1, stateRevision: 1, revocations: [], grants: [], firstS: 2 });
  if (!ready.ok || !image.ok) throw new Error('fixture');
  out({ v: 1, t: 'hello', ch: 0, ...challenge, protocolVersions: ['trunk/1'] });
  inn({ v: 1, t: 'auth', ch: 0, s: 0, ...challenge, enrolmentRef: SCOPE.enrolmentRef, nodeId: 'node-1', protocolVersions: ['trunk/1'], clientTime: STAMP, sig: Buffer.alloc(64).toString('base64'), clientMeta: { clientVersion: '1.0.0', platform: 'linux', arch: 'x64' } });
  out(withoutS(ready.record));
  for (const record of image.records) out(withoutS(record));
  inn({ v: 1, t: 'state.applied', ch: 0, s: 1, syncGeneration: 1, stateRevision: 1, imageSha256: image.imageSha256 });
  out({ v: 1, t: 'state.active', ch: 0, syncGeneration: 1, stateRevision: 1, imageSha256: image.imageSha256 });
};
const proof = (bindNonce: string, s: number, pair = enrolled): Record<string, unknown> => {
  const raw = rawEd25519PublicKey(pair.publicKey);
  const instancePublicKey = Buffer.from(raw).toString('base64');
  const core = { ...SCOPE, endpoint: ENDPOINT, nodeId: 'node-1', instanceId: 'instance-1', instancePublicKey, bindNonce };
  return { v: 1, t: 'instance.bind', ch: 0, s, instanceId: 'instance-1', instancePublicKey, bindNonce, instanceFingerprint: trunkEd25519Fingerprint(raw), sig: edSign(null, Buffer.from(jcsCanonicalize(core), 'utf8'), pair.privateKey).toString('base64') };
};
const bindingOf = async (read: () => unknown = live) => {
  const binding = await createTrunkBinding({ attachment: SCOPE, authorizedNodes: ['node-1'], role: 'app', store: { findEnrolment: async () => read() } as never, link: { verifyAuth: () => ({ ok: true, protocolVersion: 'trunk/1', bindNonce: NONCE }), currentAuthorityRevision: () => 1 } });
  if (binding === null) throw new Error('expected a live enrolment');
  activate(binding.link);
  return binding;
};

it('trunk_binding_requires_fresh_enrolled_proof_for_current_generation', async () => {
  const binding = await bindingOf();
  expect(await binding.admit(proof(binding.link.instanceNonce() as string, 2, generateKeyPairSync('ed25519')))).toMatchObject({ ok: true });
  expect(binding.evidenceOf('instance-1')).toBeNull();
  const consumed = binding.link.instanceNonce() as string;
  expect(await binding.admit(proof(consumed, 3))).toMatchObject({ ok: true });
  const evidence = binding.evidenceOf('instance-1');
  expect(evidence).toMatchObject({ generation: 1, instanceId: 'instance-1', enrolmentRef: 'ref-1' });
  expect(binding.authorizes(evidence)).toBe(true);
  expect(binding.authorizes(evidence ? { ...evidence } : null)).toBe(false);
  expect((await bindingOf()).authorizes(evidence)).toBe(false);
  expect(await binding.admit(proof(binding.link.instanceNonce() as string, 4))).toMatchObject({ ok: true });
  expect(binding.authorizes(evidence)).toBe(false);
  expect(await binding.admit(proof(consumed, 5))).toMatchObject({ ok: true });
  expect(binding.link.instanceStatus('instance-1')).toBe('refused');
  expect(binding.evidenceOf('instance-1')).toBeNull();
  expect(await binding.admit(proof(binding.link.instanceNonce() as string, 6))).toMatchObject({ ok: true });
  const current = binding.evidenceOf('instance-1');
  binding.link.beginGeneration(2, binding.link.lifecycleToken());
  expect([binding.evidenceOf('instance-1'), binding.authorizes(current)]).toEqual([null, false]);
});

it('drift, disconnect and late completion invalidate evidence', async () => {
  expect(await createTrunkBinding({ attachment: SCOPE, authorizedNodes: ['node-1'], role: 'app', store: { findEnrolment: async () => null } })).toBeNull();
  let reads = 0;
  const moved = await bindingOf(() => ((reads += 1) > 1 ? live(generateKeyPairSync('ed25519')) : live()));
  expect(await moved.admit(proof(moved.link.instanceNonce() as string, 2))).toMatchObject({ ok: true });
  expect(moved.evidenceOf('instance-1')).toBeNull();
  const open = await bindingOf();
  expect(await open.admit(proof(open.link.instanceNonce() as string, 2))).toMatchObject({ ok: true });
  const bound = open.evidenceOf('instance-1');
  expect(open.authorizes(bound)).toBe(true);
  open.close('disconnected');
  expect([open.evidenceOf('instance-1'), open.authorizes(bound)]).toEqual([null, false]);
  const racing = await bindingOf();
  const late = racing.admit(proof(racing.link.instanceNonce() as string, 2));
  racing.close('disconnected');
  expect(await late).toMatchObject({ ok: true });
  expect(racing.evidenceOf('instance-1')).toBeNull();
});
