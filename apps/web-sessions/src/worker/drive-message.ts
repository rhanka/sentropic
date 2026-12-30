import type { SessionTurn } from '../../../../packages/llm-mesh/src/sessions/contract.js';
import { findDriveTag, maxTagChars } from '../../../../packages/llm-mesh/src/sessions/tags.js';
import { holdsPrivateKey, maskValues } from '../../../../packages/cluster-mesh/src/shared/secret-values.js';
import type { DriveState } from '../store/drive.js';

export function safeDriveText(text: string) {
  return holdsPrivateKey(text) ? '[masked]' : maskValues(text).replace(/[\u0000-\u0008\u202a-\u202e\u2066-\u2069]/g, '');
}

export function driveCandidate(state: DriveState, turn: SessionTurn, from: string, replyTo: string, now: number) {
  const tag = findDriveTag(turn, from, state.rules, now);
  if (tag) return { rule: tag.rule, text: safeDriveText(tag.message) };
  if (turn.role !== 'assistant' || turn.state !== 'complete') return;
  const previous = state.proposals.find(row => row.phase === 'sent' && row.replyTo === replyTo);
  const outward = state.rules.find(rule => rule.id === previous?.ruleId && rule.to === from
    && rule.returnAnswer && Date.parse(rule.until) > now);
  if (!outward) return;
  const returns = state.rules.filter(rule => rule.from === from && rule.to === outward.from
    && rule.kinds.includes('result') && Date.parse(rule.until) > now);
  if (returns.length === 1) return { rule: returns[0], text: safeDriveText(turn.text).slice(0, maxTagChars) };
}
