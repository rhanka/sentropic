import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { resolveEnrolmentKeyBinding } from '../../../src/services/cluster-mesh/enrollment-binding';

const attachment = { meshId: 'mesh-1', tenantId: 'tenant-1', enrolmentRef: 'ref-1' };

/** A real Ed25519 instance identity in the canonical raw-32 base64 stored form. */
const enrolledKey = () => {
  const { publicKey } = generateKeyPairSync('ed25519');
  const raw = new Uint8Array(publicKey.export({ format: 'der', type: 'spki' }).subarray(12));
  return { raw, canonical: Buffer.from(raw).toString('base64') };
};

const enrolled = enrolledKey();

const record = (overrides: Record<string, unknown> = {}) =>
  ({
    ...attachment,
    status: 'live',
    hardExpiresAt: '2999-01-01T00:00:00.000Z',
    instances: [{ instanceId: 'instance-1', instancePublicKey: enrolled.canonical, status: 'live' }],
    ...overrides,
  }) as never;

const repository = (read: () => unknown) => ({ findEnrolment: async () => read() });

describe('resolveEnrolmentKeyBinding', () => {
  it('authenticated_attachment_resolves_only_live_enrolled_keys', async () => {
    let current: unknown = record();
    const binding = await resolveEnrolmentKeyBinding({ store: repository(() => current), attachment });
    expect(Buffer.from(binding!.instanceKeyOf('instance-1') ?? [])).toEqual(Buffer.from(enrolled.raw));
    expect(binding!.instanceKeyOf('instance-2')).toBeNull();
    expect(await binding!.isCurrent()).toBe(true);
    current = record({ status: 'revoked', revokedAt: '2025-01-01T00:00:00.000Z' });
    expect(await binding!.isCurrent()).toBe(false);
    expect(binding!.instanceKeyOf('instance-1')).toBeNull();
  });

  it('missing revoked and unrelated enrollments supply no eligible key', async () => {
    expect(await resolveEnrolmentKeyBinding({ store: repository(() => null), attachment })).toBeNull();
    const revoked = record({ revokedAt: '2025-01-01T00:00:00.000Z' });
    expect(await resolveEnrolmentKeyBinding({ store: repository(() => revoked), attachment })).toBeNull();
    const unrelated = record({ enrolmentRef: 'ref-2' });
    expect(await resolveEnrolmentKeyBinding({ store: repository(() => unrelated), attachment })).toBeNull();
  });

  it('key replacement invalidates the previous enrollment binding', async () => {
    const replacement = enrolledKey();
    let current: unknown = record();
    const binding = await resolveEnrolmentKeyBinding({ store: repository(() => current), attachment });
    current = record({
      instances: [{ instanceId: 'instance-1', instancePublicKey: replacement.canonical, status: 'live' }],
    });
    expect(await binding!.isCurrent()).toBe(false);
    expect(binding!.instanceKeyOf('instance-1')).toBeNull();
  });

  it('repository failure cannot establish authority', async () => {
    const failing = {
      findEnrolment: async () => {
        throw new Error('repository-unavailable');
      },
    };
    expect(await resolveEnrolmentKeyBinding({ store: failing, attachment })).toBeNull();
    let outage = false;
    const flaky = {
      findEnrolment: async () => {
        if (outage) throw new Error('repository-unavailable');
        return record();
      },
    };
    const binding = await resolveEnrolmentKeyBinding({ store: flaky, attachment });
    outage = true;
    expect(await binding!.isCurrent()).toBe(false);
    expect(binding!.instanceKeyOf('instance-1')).toBeNull();
  });
});
