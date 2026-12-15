// S01a: adapt the asynchronous enrolment repository to the synchronous
// instance-key lookup the trunk needs on one authenticated attachment.
import type { EnrolmentRecord } from '../../../../packages/cluster-mesh/src/node-enrolment/types';
import type { EnrolmentStore } from '../../../../packages/cluster-mesh/src/node-enrolment/store-contract';
import { decodePublicKey } from '../../../../packages/cluster-mesh/src/node-enrolment/signing';
import type { TrunkAttachmentScope } from '../../../../packages/cluster-mesh/src/trunk/catalogue';

/** The bounded, attachment-scoped authority view a trunk link proves a bind against. */
export interface EnrolmentKeyBinding {
  instanceKeyOf(instanceId: string): Uint8Array | null;
  isCurrent(): Promise<boolean>;
}
export interface EnrolmentKeyBindingOptions {
  readonly store: Pick<EnrolmentStore, 'findEnrolment'>;
  readonly attachment: TrunkAttachmentScope;
  readonly maxInstances?: number;
}
const DEFAULT_MAX_INSTANCES = 64;

// The immutable attachment-local snapshot: a record that cannot establish
// authority for exactly this attachment yields none, never a partial view.
const liveKeys = (
  record: EnrolmentRecord | null,
  attachment: TrunkAttachmentScope,
  maxInstances: number,
): Map<string, string> | null => {
  if (record === null || record.status !== 'live' || record.revokedAt !== undefined) return null;
  if (record.meshId !== attachment.meshId || record.tenantId !== attachment.tenantId) return null;
  if (record.enrolmentRef !== attachment.enrolmentRef) return null;
  if (Date.parse(record.hardExpiresAt) <= Date.now()) return null;
  const live = record.instances.filter((instance) => instance.status === 'live');
  if (live.length === 0 || live.length > maxInstances) return null;
  return new Map(live.map((instance) => [instance.instanceId, instance.instancePublicKey]));
};
const sameKeys = (left: Map<string, string>, right: Map<string, string>): boolean =>
  left.size === right.size && [...left].every(([id, key]) => right.get(id) === key);

export async function resolveEnrolmentKeyBinding({
  store, attachment, maxInstances = DEFAULT_MAX_INSTANCES,
}: EnrolmentKeyBindingOptions): Promise<EnrolmentKeyBinding | null> {
  const read = async () => liveKeys(
    await store.findEnrolment(attachment.enrolmentRef).catch(() => null),
    attachment,
    maxInstances,
  );
  let admitted = await read();
  if (admitted === null) return null;
  return {
    instanceKeyOf: (instanceId) => decodePublicKey(admitted?.get(instanceId) ?? ''),
    // An authoritative re-read that moved on kills this snapshot for good.
    isCurrent: async () => {
      const revalidated = await read();
      const unchanged = admitted !== null && revalidated !== null && sameKeys(admitted, revalidated);
      if (!unchanged) admitted = null;
      return unchanged;
    },
  };
}
