import type { Base } from './tables.js';

export type ChildRight = 'scores' | 'stars';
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

export const isChildRight = (right: unknown): right is ChildRight => right === 'scores' || right === 'stars';

export function childRights(base: Base) {
  const read = base.prepare('select revision, suspended, scores_at, stars_at from child_rights where child = ?');
  const notices = base.prepare('select version, accepted_at as acceptedAt, revision from child_notice where child = ? order by revision desc');
  const accept = base.prepare('insert into child_notice (child, revision, version, accepted_at) values (?, ?, ?, ?)');
  const stop = base.prepare(`update child_rights set revision = revision + 1,
    suspended = case when ? = 'all' then 1 else suspended end,
    scores_at = case when ? in ('scores', 'all') then null else scores_at end,
    stars_at = case when ? in ('stars', 'all') then null else stars_at end where child = ?`);
  const resume = base.prepare(`update child_rights set revision = revision + 1,
    suspended = 0, scores_at = null, stars_at = null where child = ?`);
  const bump = base.prepare('update child_rights set revision = revision + 1 where child = ?');
  const grant = {
    scores: base.prepare('update child_rights set revision = revision + 1, scores_at = ? where child = ?'),
    stars: base.prepare('update child_rights set revision = revision + 1, stars_at = ? where child = ?'),
  };
  return {
    state(childId: string) {
      const row = read.get(childId) as { revision: number; suspended: number; scores_at: number | null; stars_at: number | null } | undefined;
      return row && {
        childId, revision: row.revision, state: (row.suspended ? 'suspended' : 'active') as ChildState,
        rights: { scores: row.scores_at !== null, stars: row.stars_at !== null },
      };
    },
    notices: (childId: string) => notices.all(childId) as unknown as NoticeAcceptance[],
    latest: (childId: string) => notices.get(childId) as unknown as NoticeAcceptance | undefined,
    accept: (child: ChildRevision, version: string, now: number) => accept.run(child.childId, child.revision, version, now),
    grant: (childId: string, right: ChildRight, now: number) => grant[right].run(now, childId),
    stop: (childId: string, right: ChildRight | 'all') => stop.run(right, right, right, childId),
    resume: (childId: string) => resume.run(childId),
    bump: (childId: string) => bump.run(childId),
  };
}
