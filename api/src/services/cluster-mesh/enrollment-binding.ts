// S01a: adapt the asynchronous enrolment repository to the synchronous
// instance-key lookup the trunk needs on one authenticated attachment.
import type { EnrolmentStore } from '../../../../packages/cluster-mesh/src/node-enrolment/store-contract';
import type { TrunkAttachmentScope } from '../../../../packages/cluster-mesh/src/trunk/catalogue';

/** The bounded, attachment-scoped authority view a trunk link proves a bind against. */
export interface EnrolmentKeyBinding {
  instanceKeyOf(instanceId: string): Uint8Array | null;
  isCurrent(): Promise<boolean>;
}

export interface EnrolmentKeyBindingOptions {
  readonly store: Pick<EnrolmentStore, 'findEnrolment'>;
  readonly attachment: TrunkAttachmentScope;
  readonly now?: () => number;
  readonly maxInstances?: number;
}

export async function resolveEnrolmentKeyBinding(
  _options: EnrolmentKeyBindingOptions,
): Promise<EnrolmentKeyBinding | null> {
  return null;
}
