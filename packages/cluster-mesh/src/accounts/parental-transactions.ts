// SPDX-License-Identifier: Apache-2.0

import type { ChildRevision, ChildRight, ChildStatus, NoticeAcceptance, childRights } from './child-rights.js';
import { parentalFamily } from './parental-family.js';
import type { Nickname, Row } from './rules.js';

interface Dependencies {
  rights: ReturnType<typeof childRights>;
  write<T>(action: () => T): T;
  use<T>(action: () => T): T;
  person(id: string): Row | undefined;
  session(id: string): Row | undefined;
  children(parentId: string): readonly Row[];
  devices(childId: string): number;
  detachDevices(childId: string): void;
  isOpen(parent: Row | undefined): boolean;
  knowsCode(parent: Row, code: unknown): boolean;
  isNickname(value: unknown): value is Nickname;
  onlyKnown(): boolean;
  newChild(parent: Row, nickname: Nickname, time: number): ChildRevision;
  stopChild(childId: string): void;
  openDevice(childId: string, time: number): string;
  noticeVersion(): string | undefined;
  now(): number;
}

export interface NoticeDecision {
  readonly code: string;
  readonly guardian: boolean;
  readonly noticeVersion: string;
}

export interface ParentalChild extends ChildStatus {
  readonly nickname: Nickname;
}

export interface ParentalFamily {
  readonly parentId: string;
  readonly noticeVersion: string | undefined;
  readonly children: readonly (ParentalChild & { readonly devices: number; readonly notices: readonly NoticeAcceptance[] })[];
}

type RevisionResult = ChildStatus | false | 'stale';

/** Server-only hooks run synchronously in the accounts SQLite transaction.
 * Return false without writes when declining a check. A thrown error rolls back both stores' writes in this database.
 */
export interface ParentalTransactions {
  family(session: string): ParentalFamily | undefined;
  child(session: string): ParentalChild | undefined;
  confirmChild(session: string, input: NoticeDecision & { readonly nickname: Nickname },
    spend: (parentId: string, time: number) => boolean, approve: (child: ChildRevision, time: number) => undefined): ChildRevision | false;
  acceptNotice(session: string, target: ChildRevision, input: NoticeDecision): RevisionResult;
  approveDevice(session: string, childId: string, code: string, approve: (child: ChildRevision, time: number) => boolean): boolean;
  redeemDevice(target: ChildRevision, spend: (child: ChildRevision, time: number) => boolean): string | false;
  grant(session: string, target: ChildRevision, right: ChildRight, code: string, ready: (childId: string) => boolean): RevisionResult;
  withdraw(session: string, childId: string, right: ChildRight, recordStop: (child: ChildRevision) => undefined): ChildStatus | false;
  detach(session: string, childId: string, recordStop: (child: ChildRevision) => undefined): ChildStatus | false;
  resume(session: string, target: ChildRevision, input: NoticeDecision, ready: (childId: string, time: number) => boolean): RevisionResult;
  useRight<T>(session: string, target: ChildRevision, right: ChildRight,
    operation: () => T & (T extends PromiseLike<unknown> ? never : unknown)): T | false;
}

export function createParentalTransactions(deps: Dependencies): ParentalTransactions {
  const { rights, write, now, noticeVersion } = deps;
  const { accepted, reads } = parentalFamily(deps);
  const parentIn = (session: string) => {
    const actor = deps.session(session);
    return actor?.kind === 'adult' ? actor : undefined;
  };
  const owns = (parent: Row, childId: string) => deps.person(childId)?.guardian === parent.id;
  const opens = (parent: Row, code: string) => !deps.onlyKnown() && deps.isOpen(parent) && deps.knowsCode(parent, code);
  const currentNotice = (decision: NoticeDecision) =>
    decision.guardian === true && !!decision.noticeVersion && decision.noticeVersion === noticeVersion();

  return {
    ...reads,
    /** Spend the exact claim and its digits, then persist a device-bound approval in this transaction. */
    confirmChild(session: string, input: NoticeDecision & { readonly nickname: Nickname },
      spend: (parentId: string, time: number) => boolean, approve: (child: ChildRevision, time: number) => undefined) {
      return write(() => {
        const parent = parentIn(session);
        if (!parent || !currentNotice(input) || !deps.isNickname(input.nickname) || !opens(parent, input.code)) return false;
        const time = now();
        if (!spend(parent.id, time)) return false;
        const child = deps.newChild(parent, input.nickname, time);
        rights.accept(child, input.noticeVersion, time);
        approve(child, time);
        return child;
      });
    },

    acceptNotice(session, target, input) {
      return write(() => {
        const parent = parentIn(session);
        if (!parent || !owns(parent, target.childId)) return false;
        const child = rights.state(target.childId)!;
        if (child.revision !== target.revision) return 'stale' as const;
        if (child.state !== 'active' || !currentNotice(input) || !opens(parent, input.code)) return false;
        if (accepted(child.childId, input.noticeVersion)) return child;
        rights.bump(child.childId);
        const updated = rights.state(child.childId)!;
        rights.accept(updated, input.noticeVersion, now());
        return updated;
      });
    },

    /** The host verifies and consumes returning-device digits while persisting the approval. */
    approveDevice(session: string, childId: string, code: string, approve: (child: ChildRevision, time: number) => boolean) {
      return write(() => {
        const parent = parentIn(session);
        const child = parent && owns(parent, childId) && rights.state(childId, false);
        return !!child && child.state === 'active' && accepted(childId, noticeVersion()) && opens(parent, code)
          && approve({ childId, revision: child.revision }, now());
      });
    },

    /** Returns the new server-only cookie secret after spending the waiting device's approval. */
    redeemDevice(target: ChildRevision, spend: (child: ChildRevision, time: number) => boolean) {
      return write(() => {
        const child = rights.state(target.childId, false);
        const guardian = deps.person(target.childId)?.guardian;
        if (!child || child.revision !== target.revision || child.state !== 'active' || !guardian || deps.onlyKnown()
          || !deps.isOpen(deps.person(guardian)) || !accepted(target.childId, noticeVersion())) return false;
        const time = now();
        return spend(target, time) && deps.openDevice(target.childId, time);
      });
    },

    grant(session: string, target: ChildRevision, right: ChildRight, code: string, ready: (childId: string) => boolean) {
      return write(() => {
        const parent = parentIn(session);
        if (!parent || !owns(parent, target.childId) || !rights.allows(right)) return false;
        const child = rights.state(target.childId)!;
        if (child.revision !== target.revision) return 'stale' as const;
        if (child.state !== 'active' || !accepted(child.childId, noticeVersion()) || !opens(parent, code) || !ready(child.childId)) return false;
        if (!child.rights[right]) rights.grant(child.childId, right, now());
        return rights.state(child.childId)!;
      });
    },

    /** Journal the stop and clean the affected use in the same transaction. */
    withdraw(session: string, childId: string, right: ChildRight | 'all', recordStop: (child: ChildRevision) => undefined) {
      return write(() => {
        const parent = parentIn(session);
        if (!parent || !owns(parent, childId) || (right !== 'all' && !rights.allows(right))) return false;
        rights.stop(childId, right);
        if (right === 'all') deps.stopChild(childId);
        const child = rights.state(childId)!;
        recordStop({ childId, revision: child.revision });
        return child;
      });
    },

    detach(session: string, childId: string, recordStop: (child: ChildRevision) => undefined) {
      return write(() => {
        const parent = parentIn(session);
        if (!parent || !owns(parent, childId)) return false;
        deps.detachDevices(childId);
        const child = rights.state(childId)!;
        recordStop({ childId, revision: child.revision });
        return child;
      });
    },

    resume(session: string, target: ChildRevision, input: NoticeDecision, ready: (childId: string, time: number) => boolean) {
      return write(() => {
        const parent = parentIn(session);
        if (!parent || !owns(parent, target.childId)) return false;
        const child = rights.state(target.childId)!;
        if (child.revision !== target.revision) return 'stale' as const;
        if (child.state !== 'suspended' || !currentNotice(input) || !opens(parent, input.code)) return false;
        const time = now();
        if (!ready(child.childId, time)) return false;
        rights.resume(child.childId);
        const resumed = rights.state(child.childId)!;
        rights.accept(resumed, input.noticeVersion, time);
        return resumed;
      });
    },

    /** Use the same write lock for the final rights check and the private data operation. */
    useRight<T>(session: string, target: ChildRevision, right: ChildRight,
      operation: () => T & (T extends PromiseLike<unknown> ? never : unknown)): T | false {
      return deps.use(() => {
        const actor = deps.session(session);
        if (actor?.kind !== 'child' || actor.id !== target.childId || !actor.guardian || !rights.allows(right) || deps.onlyKnown()) return false;
        const child = rights.state(actor.id)!;
        if (child.revision !== target.revision || child.state !== 'active' || !child.rights[right]
          || !deps.isOpen(deps.person(actor.guardian)) || !accepted(actor.id, noticeVersion())) return false;
        return operation();
      });
    },
  };
}
