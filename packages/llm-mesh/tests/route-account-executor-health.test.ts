import { describe, expect, it } from 'vitest';
import { InMemoryRoutePlanner } from '../src/route-planner.js';
import {
  ScriptedRouteDirectory, httpError, priorityPolicyOverride, prioritySubject,
  terminalCount,
} from './fixtures/priority-executor.js';

const generateDispatch = (attempt: { generate: (r: never) => Promise<unknown> }) =>
  attempt.generate({ messages: [{ role: 'user', content: 'hi' }] } as never);

describe('priority executor health integration', () => {
  it('keeps the secondary healthy after the primary is rate limited (T21)', async () => {
    const directory = new ScriptedRouteDirectory();
    directory.generateBehaviors.set('acct_primary', [
      async () => { throw httpError(429, { retryAfterMs: 60_000 }); },
    ]);
    const planner = new InMemoryRoutePlanner({ directory });
    const firstPlan = await planner.plan(prioritySubject(), {
      requestedModel: 'gemini-3.5-flash', policyOverride: priorityPolicyOverride,
    });

    const result = await planner.executePriorityAccountPlan!(
      prioritySubject(), firstPlan.planRef, 'req-1', { dispatch: generateDispatch },
    );

    expect(result).toMatchObject({ kind: 'served', accountId: 'acct_secondary' });
    // Primary suppression is account-scoped: the secondary stays planned.
    const secondPlan = await planner.plan(prioritySubject(), {
      requestedModel: 'gemini-3.5-flash', policyOverride: priorityPolicyOverride,
    });
    expect(secondPlan.diagnostics.map((d) => d.diagnosticAccountRef))
      .toEqual(['acct_secondary']);
    const attempt = await planner.prepareAttempt(
      prioritySubject(), secondPlan.planRef, secondPlan.candidateRefs[0]!, 'req-2', 0,
    );
    await attempt.complete();
    const secondaryRecords = directory.records
      .filter((record) => record.accountRef === 'acct_secondary');
    expect(secondaryRecords[0]?.outcomes).toEqual([]);
    secondaryRecords.forEach((record) => expect(terminalCount(record)).toBe(1));
  });
});
