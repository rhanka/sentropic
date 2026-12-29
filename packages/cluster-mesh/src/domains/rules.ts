import type { DomainEndReason, DomainProblem, DomainRecord, DomainSight } from './contract.js';

export const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** Also the longest time between two checks. */
export const DAY = 24 * HOUR;
const REQUEST_LIFE = 7 * DAY;
const ATTENTION_LIFE = 14 * DAY;
/** A look younger than this is not repeated. */
export const STORED_ANSWER = 20_000;
/** An ended name comes back with the same label during this time. */
export const LABEL_LIFE = 30 * DAY;
/** The time over which requests are counted. */
export const REQUESTS_TIME = 7 * DAY;

export const at = (time: string | null): number => Date.parse(time!);
export const iso = (time: number): string => new Date(time).toISOString();
export const isWaiting = (record: DomainRecord): boolean =>
  record.state === 'waiting_dns' || record.state === 'waiting_certificate';

/** When the record ends if nothing gets better. */
export const endOf = (record: DomainRecord): number | null => {
  if (isWaiting(record)) return at(record.createdAt) + REQUEST_LIFE;
  return record.state === 'attention' ? at(record.problemSince) + ATTENTION_LIFE : null;
};

/** Computed when shown, so it never hides nor resets a problem of the DNS lines. */
export const certificateProblem = (record: DomainRecord, now: number): DomainProblem | null => {
  if (record.state === 'waiting_certificate') return now - at(record.provedAt) > HOUR ? 'certificate_delayed' : null;
  if (record.state !== 'active' && record.state !== 'attention') return null;
  return at(record.certificateUntil) - now < 10 * DAY ? 'certificate_expiring' : null;
};

/** Waiting: every 30 minutes for a day, then every 2 hours. Proved with its certificate: every day, or an hour later with a problem. */
export const nextCheck = (record: DomainRecord, now: number): string => {
  if (isWaiting(record)) return iso(Math.min(endOf(record)!, now + (now - at(record.createdAt) < DAY ? 30 * MINUTE : 2 * HOUR)));
  return iso(now + (record.problem === null ? DAY : HOUR));
};

const problemIn = (label: string, sight: DomainSight): DomainProblem | null => {
  if (sight.status === 'silent') return 'dns_silent';
  if (sight.address === 'missing') return 'records_missing';
  if (sight.address === 'elsewhere') return 'points_elsewhere';
  if (sight.ipv6Elsewhere) return 'ipv6_points_elsewhere';
  if (!sight.labels.includes(label)) return 'proof_missing';
  if (!sight.certificateAllowed) return 'certificate_not_allowed';
  return sight.labels.length > 1 ? 'two_labels' : null;
};

export const ended = (record: DomainRecord, reason: DomainEndReason, now: number): DomainRecord =>
  ({ ...record, state: 'ended', nextCheckAt: null, endedAt: iso(now), endReason: reason });

/** The record after one look at the DNS. */
export const afterLook = (record: DomainRecord, sight: DomainSight, now: number): DomainRecord => {
  const problem = problemIn(record.label, sight);
  const labels = sight.status === 'silent' ? [] : sight.labels;
  const next = { ...record, checkedAt: iso(now), problem, seen: sight.status === 'silent' ? record.seen : sight.seen };
  if (record.provedAt !== null && labels.length > 0 && !labels.includes(record.label)) return ended(next, 'moved', now);
  const planned = (change: Partial<DomainRecord>): DomainRecord => {
    const changed = { ...next, ...change };
    return { ...changed, nextCheckAt: nextCheck(changed, now) };
  };
  // While two labels are there, the present holder keeps the name.
  if (problem === null || (problem === 'two_labels' && record.provedAt !== null)) {
    if (record.state === 'waiting_dns') return planned({ state: 'waiting_certificate', provedAt: iso(now) });
    return planned({ state: record.state === 'attention' ? 'active' : record.state, problemSince: null });
  }
  if (isWaiting(record)) return planned({});
  if (record.state === 'attention') return now >= endOf(record)! ? ended(next, 'lines_gone', now) : planned({});
  if (record.problemSince === null) return planned({ problemSince: iso(now) });
  return now - at(record.problemSince) >= HOUR ? planned({ state: 'attention', problemSince: iso(now) }) : planned({});
};
