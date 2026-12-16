// S01b: host-owned trunk link and admitted instance proof for one authenticated attachment.
import { randomBytes } from 'node:crypto';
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
  const linkId = randomBytes(16).toString('base64url');
  const held = new Map<string, TrunkBindingEvidence>();
  const latest = new Map<string, number>();
  let turn = 0;
  const evidenceOf = (instanceId: string): TrunkBindingEvidence | null => {
    const evidence = held.get(instanceId) ?? null;
    if (evidence !== null && (link.termination() !== null || evidence.generation !== link.generation() || link.instanceStatus(instanceId) !== 'live' || keys.instanceKeyOf(instanceId) === null)) held.delete(instanceId);
    return held.get(instanceId) ?? null;
  };
  return {
    link,
    async admit(record) {
      const generation = link.generation();
      const result = link.dispatchInbound(link.transport(), record);
      const bound = result.ok ? result.emitted[0] : undefined;
      if (bound?.t !== 'instance.bound') return result;
      const instanceId = bound.instanceId as string;
      const seq = (turn += 1);
      latest.set(instanceId, seq);
      if (bound.status !== 'live') { held.delete(instanceId); return result; }
      if (!(await keys.isCurrent())) { held.clear(); return result; }
      if (link.termination() !== null || link.generation() !== generation || latest.get(instanceId) !== seq || link.instanceStatus(instanceId) !== 'live') return result;
      held.set(instanceId, Object.freeze({ linkId, generation, instanceId, enrolmentRef: attachment.enrolmentRef }));
      return result;
    },
    evidenceOf,
    authorizes: (candidate) => candidate !== null && evidenceOf(candidate.instanceId) === candidate,
    close(code) {
      turn += 1; held.clear(); latest.clear();
      if (link.termination() === null) link.terminate(code, { lifecycleToken: link.lifecycleToken() });
    },
  };
}
