// S01b: the host owns the trunk link of one authenticated attachment and the
// admitted instance proof of its current generation, as host-owned evidence.
import type { TrunkAttachmentScope } from '../../../../packages/cluster-mesh/src/trunk/catalogue';
import { createTrunkLinkOwner, type TrunkInboundResult, type TrunkLinkOwner, type TrunkLinkOwnerOptions } from '../../../../packages/cluster-mesh/src/trunk/link';
import { resolveEnrolmentKeyBinding, type EnrolmentKeyBindingOptions } from './enrollment-binding';

/** The admitted proof of one enrolled instance on one link generation. */
export interface TrunkBindingEvidence {
  readonly linkId: string;
  readonly generation: number;
  readonly instanceId: string;
  readonly enrolmentRef: string;
}
export interface TrunkBindingOptions {
  readonly attachment: TrunkAttachmentScope;
  readonly authorizedNodes: readonly string[];
  readonly role: TrunkLinkOwnerOptions['role'];
  readonly store: EnrolmentKeyBindingOptions['store'];
  readonly link?: Omit<TrunkLinkOwnerOptions, 'attachment' | 'authorizedNodes' | 'role' | 'instanceKeyOf'>;
}
export interface TrunkBinding {
  readonly link: TrunkLinkOwner;
  admit(record: unknown): Promise<TrunkInboundResult>;
  evidenceOf(instanceId: string): TrunkBindingEvidence | null;
  authorizes(evidence: TrunkBindingEvidence | null): boolean;
  close(code: string): void;
}

export async function createTrunkBinding({ attachment, authorizedNodes, role, store, link: hostLink = {} }: TrunkBindingOptions): Promise<TrunkBinding | null> {
  const keys = await resolveEnrolmentKeyBinding({ store, attachment });
  if (keys === null) return null;
  const link = createTrunkLinkOwner({ ...hostLink, attachment, authorizedNodes, role, instanceKeyOf: (id) => keys.instanceKeyOf(id) });
  return {
    link,
    async admit(record) {
      // RED: the admitted outcome is not yet retained as evidence of this generation.
      return link.dispatchInbound(link.transport(), record);
    },
    evidenceOf: () => null,
    authorizes: () => false,
    close(code) {
      if (link.termination() === null) link.terminate(code, { lifecycleToken: link.lifecycleToken() });
    },
  };
}
