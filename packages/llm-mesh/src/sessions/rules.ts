import type { DriveRule, SessionRecord } from './contract.js';
import { driveKinds } from './tags.js';

export const driveDayMs = 24 * 60 * 60 * 1_000;
export type RuleDraft = Pick<DriveRule, 'from' | 'to' | 'mode' | 'returnAnswer' | 'kinds'>
  & { maxPerDay?: number; days?: number };

export function makeDriveRule(draft: RuleDraft, destination: Pick<SessionRecord, 'id' | 'accountKind'>,
  id: string, now: number): DriveRule {
  const { from, to, kinds, mode, returnAnswer, maxPerDay = 10, days = 7 } = draft;
  const bounded = (number: number, max: number) => Number.isInteger(number) && number >= 1 && number <= max;
  if (!from || from === to || to !== destination.id || !['ask', 'send'].includes(mode) || typeof returnAnswer !== 'boolean'
    || !Array.isArray(kinds) || !kinds.length || kinds.some(kind => !driveKinds.includes(kind))
    || !bounded(maxPerDay, 50) || !bounded(days, 30)) throw Error('rule');
  return { id, ref: id, from, to, kinds: [...new Set(kinds)], returnAnswer,
    mode: destination.accountKind === 'work' ? 'ask' : mode, maxPerDay, until: new Date(now + days * driveDayMs).toISOString() };
}

export function ruleDecision(rule: DriveRule, usedToday: number, automatic: number, now: number, approved: boolean):
  1 | 2 | 3 | 'expired' | 'limit' | 'ask' {
  if (!(Date.parse(rule.until) > now)) return 'expired';
  if (usedToday >= rule.maxPerDay) return 'limit';
  if (approved) return 1;
  if (rule.mode === 'ask' || automatic >= 3) return 'ask';
  return automatic === 0 ? 1 : automatic === 1 ? 2 : 3;
}
