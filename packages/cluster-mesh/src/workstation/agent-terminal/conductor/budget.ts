// SPDX-License-Identifier: Apache-2.0
import { HOUR } from '../session/conversation.js';
import type { Exchange, Work } from '../types.js';

export interface BudgetLimits {
  /** Address of the session that coordinates this one. It can be written to before it wrote. */
  readonly coordinator: string | null;
  readonly repliesPerHour: number;
  /** Messages to one session without a new one from it. */
  readonly repliesInARow: number;
  /** Turns of any origin. Typed text counts: another program can type in a pane. */
  readonly turnsPerHour: number;
  /** Tokens in and out of the model calls. */
  readonly tokensPerHour: number;
}
export interface ReplyBudget {
  received(from: string): void;
  sent(to: string, at: number): () => void;
  /** Why no message can leave for this session now, or null. */
  refusal(to: string, at: number): string | null;
  worked(more: { readonly turns?: number; readonly tokens?: number }, at: number): void;
  /** What is used up, or null: before a turn, and before a model call inside a turn. */
  turn(at: number): string | null;
  call(at: number): string | null;
}

/** Two agents that answer each other must stop by themselves, and a session that only asks must not spend without an end. The past
 *  comes from the journal: a restart gives no new allowance. */
export function createReplyBudget(limits: BudgetLimits, past: readonly Exchange[] = [], hour: readonly Work[] = []): ReplyBudget {
  const left = new Map<string, number>();
  let work = [...hour];
  const add = (at: number, more: Partial<Work>): void => { work = [...work.filter((one) => one.at > at - HOUR), { at, turns: 0, sent: 0, tokens: 0, ...more }]; };
  const used = (name: 'turns' | 'sent' | 'tokens', at: number): number => work.reduce((all, one) => (one.at > at - HOUR ? all + one[name] : all), 0);
  const less = (to: string): void => { left.set(to, (left.get(to) ?? 0) - 1); };
  if (limits.coordinator) left.set(limits.coordinator, limits.repliesInARow);
  const budget: ReplyBudget = {
    received: (from) => { left.set(from, limits.repliesInARow); },
    sent(to, at) {
      less(to);
      add(at, { sent: 1 });
      const charge = work.at(-1)!;
      return () => {
        work = work.filter(one => one !== charge);
        left.set(to, Math.min(limits.repliesInARow, left.get(to)! + 1));
      };
    },
    refusal(to, at) {
      if (!left.has(to)) return `only these sessions can be written to: ${[...left.keys()].join(', ') || 'none yet'}`;
      if (left.get(to)! <= 0) return `${to} has not written since the last message: wait for its answer`;
      if (used('sent', at) >= limits.repliesPerHour) return `the limit of ${limits.repliesPerHour} messages in one hour is reached`;
      return null;
    },
    worked: (more, at) => add(at, more),
    turn: (at) => (used('turns', at) >= limits.turnsPerHour ? `${limits.turnsPerHour} turns` : budget.call(at)),
    call: (at) => (used('tokens', at) >= limits.tokensPerHour ? `${limits.tokensPerHour} tokens` : null),
  };
  for (const one of past) {
    if (one.way === 'in') budget.received(one.peer);
    else less(one.peer);
  }
  return budget;
}
