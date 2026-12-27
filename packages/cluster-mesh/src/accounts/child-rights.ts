// SPDX-License-Identifier: Apache-2.0

import type { Base } from './tables.js';

/** An application-defined right listed in AccountsOptions.childRights. */
export type ChildRight = string;
export type ChildState = 'active' | 'suspended';
export interface ChildRevision {
  readonly childId: string;
  readonly revision: number;
}
export interface NoticeAcceptance {
  readonly version: string;
  readonly acceptedAt: number;
  readonly revision: number;
}

export interface ChildStatus extends ChildRevision {
  readonly state: ChildState;
  readonly rights: Readonly<Partial<Record<ChildRight, boolean>>>;
}

export function childRights(base: Base, configured: readonly ChildRight[]) {
  const allowed = new Set(configured);
  const read = base.prepare('select revision, suspended from child_rights where child = ?');
  const grants = base.prepare('select right from child_grant where child = ?');
  const notices = base.prepare('select version, accepted_at as acceptedAt, revision from child_notice where child = ? order by revision desc');
  const accept = base.prepare('insert into child_notice (child, revision, version, accepted_at) values (?, ?, ?, ?)');
  const dropGrant = base.prepare('delete from child_grant where child = ? and right = ?');
  const dropGrants = base.prepare('delete from child_grant where child = ?');
  const suspend = base.prepare('update child_rights set revision = revision + 1, suspended = 1 where child = ?');
  const resume = base.prepare('update child_rights set revision = revision + 1, suspended = 0 where child = ?');
  const bump = base.prepare('update child_rights set revision = revision + 1 where child = ?');
  const grant = base.prepare('insert into child_grant (child, right, granted_at) values (?, ?, ?)');
  const grantsFor = (granted: ReadonlySet<string>) => Object.fromEntries([...allowed].map((right) => [right, granted.has(right)]));
  const noGrants = Object.freeze(grantsFor(new Set()));
  return {
    allows: (right: ChildRight) => allowed.has(right),
    noGrants,
    state(childId: string, visible = true): ChildStatus | undefined {
      const row = read.get(childId) as { revision: number; suspended: number } | undefined;
      return row && {
        childId, revision: row.revision, state: row.suspended ? 'suspended' : 'active',
        rights: visible && !row.suspended ? grantsFor(new Set(grants.all(childId).map(({ right }) => right as string))) : noGrants,
      };
    },
    notices: (childId: string) => notices.all(childId) as unknown as NoticeAcceptance[],
    latest: (childId: string) => notices.get(childId) as unknown as NoticeAcceptance | undefined,
    accept: (child: ChildRevision, version: string, now: number) => accept.run(child.childId, child.revision, version, now),
    grant(childId: string, right: ChildRight, now: number) {
      grant.run(childId, right, now);
      bump.run(childId);
    },
    stop(childId: string, right: ChildRight | 'all') {
      if (right === 'all') {
        dropGrants.run(childId);
        suspend.run(childId);
      } else {
        dropGrant.run(childId, right);
        bump.run(childId);
      }
    },
    revoke(childId: string) {
      dropGrants.run(childId);
      bump.run(childId);
    },
    resume: (childId: string) => resume.run(childId),
    bump: (childId: string) => bump.run(childId),
  };
}
