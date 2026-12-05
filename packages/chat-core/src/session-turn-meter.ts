export interface SessionTurnUsage {
  contextTokens: number;
  inputTokens: number;
  outputTokens: number;
  estimatedSpendMicros: number;
}

export type SessionTurnMeter = SessionTurnUsage & { elapsedMs: number; remainingBudgetMicros: number };

export function createSessionTurnMeter(budgetMicros: number, now: () => number = Date.now) {
  const started = now();
  const usage: SessionTurnUsage = { contextTokens: 0, inputTokens: 0, outputTokens: 0, estimatedSpendMicros: 0 };
  return {
    record(next: SessionTurnUsage) {
      if (Object.values(next).some(value => !Number.isSafeInteger(value) || value < 0)) throw new Error('Invalid turn usage');
      usage.contextTokens = next.contextTokens;
      usage.inputTokens += next.inputTokens;
      usage.outputTokens += next.outputTokens;
      usage.estimatedSpendMicros += next.estimatedSpendMicros;
    },
    read: (): SessionTurnMeter => ({ ...usage, elapsedMs: Math.max(0, now() - started),
      remainingBudgetMicros: Math.max(0, budgetMicros - usage.estimatedSpendMicros) }),
  };
}
