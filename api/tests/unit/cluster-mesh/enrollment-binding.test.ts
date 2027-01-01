import { generateKeyPairSync } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import type { EnrolmentRecord, InstanceIdentity } from '../../../../packages/cluster-mesh/src/node-enrolment/types';
import { resolveEnrolmentKeyBinding } from '../../../src/services/cluster-mesh/enrollment-binding';

const attachment = { meshId: 'mesh-1', tenantId: 'tenant-1', enrolmentRef: 'ref-1' };
const enrolledKey = () => generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).subarray(12);
const raw = enrolledKey();
const issuedAt = '2025-01-01T00:00:00.000Z';
const expiresAt = '2999-01-01T00:00:00.000Z';
const instance: InstanceIdentity = {
  instanceId: 'instance-1', instancePublicKey: raw.toString('base64'),
  instanceFingerprint: 'instance-fingerprint', boundAt: issuedAt, status: 'live',
};
const record: EnrolmentRecord = {
  ...attachment, endpoint: 'https://mesh.example', userId: 'user-1', nodeId: 'node-1',
  publicKey: raw.toString('base64'), fingerprint: 'node-fingerprint', deviceName: 'device-1',
  usages: ['sessions.observe'], workspaceScope: 'workspace-1',
  approval: { client: 'mesh-client', acr: '2', amr: ['pwd', 'otp'], authTime: issuedAt, jti: 'approval-1' },
  approvedAt: issuedAt, lastRefreshedAt: issuedAt, hardExpiresAt: expiresAt,
  refreshExpiresAt: expiresAt, linkAuthExpiresAt: expiresAt,
  status: 'live', stepUpRequired: false, instances: [instance],
};
const bind = (findEnrolment: () => Promise<EnrolmentRecord | null>, maxInstances?: number) =>
  resolveEnrolmentKeyBinding({ store: { findEnrolment }, attachment, maxInstances });

it('authenticated_attachment_resolves_only_live_enrolled_keys', async () => {
  const revoked: InstanceIdentity = { ...instance, instanceId: 'revoked', status: 'revoked' };
  const findEnrolment = vi.fn(async (): Promise<EnrolmentRecord> => ({ ...record, instances: [instance, revoked] }));
  const binding = await bind(findEnrolment, 1);
  expect(binding!.instanceKeyOf(instance.instanceId)).toEqual(new Uint8Array(raw));
  expect(binding!.instanceKeyOf(revoked.instanceId)).toBeNull();
  expect(binding!.instanceKeyOf('unknown')).toBeNull();
  expect(await binding!.isCurrent()).toBe(true);
  findEnrolment.mockResolvedValueOnce({ ...record, revokedAt: issuedAt });
  expect(await binding!.isCurrent()).toBe(false);
  expect(binding!.instanceKeyOf(instance.instanceId)).toBeNull();
});

it.each<[string, Partial<EnrolmentRecord> | null]>([
  ['missing', null],
  ['revoked', { status: 'revoked' }],
  ['wrong enrollment ref', { enrolmentRef: 'ref-2' }],
  ['wrong mesh', { meshId: 'mesh-2' }],
  ['wrong tenant', { tenantId: 'tenant-2' }],
  ['expired', { hardExpiresAt: issuedAt }],
  ['malformed expiry', { hardExpiresAt: 'invalid' }],
])('refuses enrollment with %s', async (_label, fields) => {
  expect(await bind(async () => fields === null ? null : { ...record, ...fields })).toBeNull();
});
it.each([NaN, Infinity, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])('refuses invalid limit %s', async (limit) => {
  expect(await bind(async () => record, limit)).toBeNull();
});
it('refuses an enrollment over the live instance cap', async () => {
  expect(await bind(async () => ({ ...record, instances: [instance, { ...instance, instanceId: 'instance-2' }] }), 1)).toBeNull();
});
it('key replacement invalidates the previous enrollment binding', async () => {
  const findEnrolment = vi.fn(async () => record);
  const binding = await bind(findEnrolment);
  findEnrolment.mockResolvedValueOnce({ ...record, instances: [{ ...instance, instancePublicKey: enrolledKey().toString('base64') }] });
  expect(await binding!.isCurrent()).toBe(false);
  expect(binding!.instanceKeyOf(instance.instanceId)).toBeNull();
});
it.each(['synchronous throw', 'rejected promise'])('repository %s invalidates authority', async (mode) => {
  const unavailable = () => { throw new Error('repository-unavailable'); };
  const fail = mode === 'synchronous throw' ? unavailable : async () => unavailable();
  const findEnrolment = vi.fn(async () => record);
  const binding = await bind(findEnrolment);
  findEnrolment.mockImplementationOnce(fail);
  expect(await binding!.isCurrent()).toBe(false);
  expect(binding!.instanceKeyOf(instance.instanceId)).toBeNull();
  expect(await bind(findEnrolment.mockImplementationOnce(fail))).toBeNull();
});
it('concurrent standalone mismatch permanently invalidates the snapshot', async () => {
  const defer = () => { let resolve!: (v: EnrolmentRecord | null) => void; return [new Promise<EnrolmentRecord | null>((r) => { resolve = r; }), resolve] as const; };
  for (const failFirst of [false, true]) {
    const [p1, r1] = defer(), [p2, r2] = defer(), reads = [Promise.resolve(record), p1, p2, Promise.resolve(record)];
    const binding = await bind(() => reads.shift()!), c1 = binding!.isCurrent(), c2 = binding!.isCurrent();
    if (failFirst) { r1({ ...record, revokedAt: issuedAt }); expect([await c1, binding!.instanceKeyOf(instance.instanceId)]).toEqual([false, null]); r2(record); expect(await c2).toBe(false); }
    else { r2(record); expect(await c2).toBe(true); r1({ ...record, revokedAt: issuedAt }); expect(await c1).toBe(false); }
    expect([binding!.instanceKeyOf(instance.instanceId), await binding!.isCurrent()]).toEqual([null, false]);
  }
});
