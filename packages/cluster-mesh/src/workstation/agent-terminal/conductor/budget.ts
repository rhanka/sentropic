import type { Exchange } from '../types.js';

export interface BudgetLimits {
  /** Address of the session that coordinates this one. It can be written to before it wrote. */
  readonly coordinator: string | null;
  readonly repliesPerHour: number;
  /** Messages to one session without a new one from it. */
  readonly repliesInARow: number;
}
export interface ReplyBudget {
  received(from: string): void;
  sent(to: string, at: number): void;
  /** Why no message can leave for this session now, or null. */
  refusal(to: string, at: number): string | null;
}

const HOUR = 3_600_000;

/** Two agents that answer each other must stop by themselves. The past comes from the journal: a restart gives no new allowance. */
export function createReplyBudget(limits: BudgetLimits, past: readonly Exchange[] = []): ReplyBudget {
  const left = new Map<string, number>(), times: number[] = [];
  if (limits.coordinator) left.set(limits.coordinator, limits.repliesInARow);
  const budget: ReplyBudget = {
    received: (from) => { left.set(from, limits.repliesInARow); },
    sent(to, at) {
      left.set(to, (left.get(to) ?? 0) - 1);
      times.push(at);
    },
    refusal(to, at) {
      if (!left.has(to)) return `only these sessions can be written to: ${[...left.keys()].join(', ') || 'none yet'}`;
      if (left.get(to)! <= 0) return `${to} has not written since the last message: wait for its answer`;
      if (times.filter((time) => time > at - HOUR).length >= limits.repliesPerHour) return `the limit of ${limits.repliesPerHour} messages in one hour is reached`;
      return null;
    },
  };
  for (const one of past) {
    if (one.way === 'in') budget.received(one.peer);
    else budget.sent(one.peer, one.at);
  }
  return budget;
}
