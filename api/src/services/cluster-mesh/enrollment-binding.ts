import type { EnrolmentStore } from '../../../../packages/cluster-mesh/src/node-enrolment/store-contract';
import { decodePublicKey } from '../../../../packages/cluster-mesh/src/node-enrolment/signing';
import type { TrunkAttachmentScope } from '../../../../packages/cluster-mesh/src/trunk/catalogue';

/** The bounded, attachment-scoped authority view a trunk link proves a bind against. */
export interface EnrolmentKeyBinding {
  instanceKeyOf(instanceId: string): Uint8Array | null;
  isCurrent(owns?: () => boolean): Promise<boolean>;
}
export interface EnrolmentKeyBindingOptions {
  readonly store: Pick<EnrolmentStore, 'findEnrolment'>;
  readonly attachment: TrunkAttachmentScope;
  readonly maxInstances?: number;
}
export async function resolveEnrolmentKeyBinding({
  store, attachment, maxInstances = 64,
}: EnrolmentKeyBindingOptions): Promise<EnrolmentKeyBinding | null> {
  if (!Number.isSafeInteger(maxInstances) || maxInstances < 1) return null;
  const read = async (): Promise<Map<string, string> | null> => {
    try {
      const record = await store.findEnrolment(attachment.enrolmentRef);
      if (record === null || record.status !== 'live' || record.revokedAt !== undefined) return null;
      if (record.meshId !== attachment.meshId || record.tenantId !== attachment.tenantId) return null;
      if (record.enrolmentRef !== attachment.enrolmentRef) return null;
      const expiry = Date.parse(record.hardExpiresAt);
      if (!Number.isFinite(expiry) || expiry <= Date.now()) return null;
      const live = record.instances.filter((instance) => instance.status === 'live');
      if (live.length === 0 || live.length > maxInstances) return null;
      return new Map(live.map((instance) => [instance.instanceId, instance.instancePublicKey]));
    } catch {
      return null;
    }
  };
  let admitted = await read(), check = 0;
  if (admitted === null) return null;
  return {
    instanceKeyOf: (instanceId) => decodePublicKey(admitted?.get(instanceId) ?? ''),
    // An authoritative re-read that moved on kills this snapshot for good.
    isCurrent: async (owns = () => true) => {
      const seq = (check += 1), revalidated = await read();
      const unchanged = admitted !== null && revalidated !== null &&
        admitted.size === revalidated.size && [...admitted].every(([id, key]) => revalidated.get(id) === key);
      if (!unchanged && seq === check && owns()) admitted = null;
      return unchanged;
    },
  };
}
