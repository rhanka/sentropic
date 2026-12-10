import { describe, expect, it, vi } from 'vitest';
import { InMemoryRoutePlanner } from '../src/route-planner.js';
import { AccountTransportAcquireError } from '../src/account-transports.js';
import { RoutePlanError } from '../src/route-planner-state.js';
import { executePriorityAccountPlan } from '../src/route-account-executor.js';
import {
  ScriptedRouteDirectory, priorityPolicyOverride, prioritySubject,
} from './fixtures/priority-executor.js';

const generateDispatch = (attempt: { generate: (r: never) => Promise<unknown> }) =>
  attempt.generate({ messages: [{ role: 'user', content: 'hi' }] } as never);

const plan = (planner: InMemoryRoutePlanner) =>
  planner.plan(prioritySubject(), {
    requestedModel: 'gemini-3.5-flash', policyOverride: priorityPolicyOverride,
  });

const run = (planner: InMemoryRoutePlanner, routePlan: Awaited<ReturnType<typeof plan>>) =>
  planner.executePriorityAccountPlan!(
    prioritySubject(), routePlan.planRef, 'req-1', { dispatch: generateDispatch },
  );

describe('priority account executor guards', () => {
  it('skips a stale candidate without dispatching it (T29)', async () => {
    const directory = new ScriptedRouteDirectory();
    directory.prepareErrors.set('acct_primary', [
      new RoutePlanError('Candidate account changed after planning', 'stale-candidate'),
    ]);
    const planner = new InMemoryRoutePlanner({ directory });

    const result = await run(planner, await plan(planner));

    expect(result.kind).toBe('served');
    expect(directory.records.map((r) => r.accountRef)).toEqual(['acct_secondary']);
  });

  it('moves on after a pre-dispatch refresh failure (T27)', async () => {
    const directory = new ScriptedRouteDirectory();
    directory.prepareErrors.set('acct_primary', [
      new AccountTransportAcquireError('token refresh failed', 'no_active_account'),
    ]);
    const planner = new InMemoryRoutePlanner({ directory });

    const result = await run(planner, await plan(planner));

    expect(result.kind).toBe('served');
    expect(directory.records.map((r) => r.accountRef)).toEqual(['acct_secondary']);
  });

  it('terminates without dispatch when the acquired identity differs from the pin (T15)', async () => {
    const directory = new ScriptedRouteDirectory();
    directory.wrongIdentityFor.add('acct_primary');
    const planner = new InMemoryRoutePlanner({ directory });
    const dispatch = vi.fn(generateDispatch);

    const result = await planner.executePriorityAccountPlan!(
      prioritySubject(), (await plan(planner)).planRef, 'req-1', { dispatch },
    );

    expect(result.kind).toBe('terminal');
    expect(dispatch).not.toHaveBeenCalled();
    expect(directory.records[0]?.cancelled).toBe(1);
  });

  it('rejects a mixed-route candidate set before dispatch (T13)', async () => {
    const prepare = vi.fn(async () => { throw new Error('must not prepare'); });
    const target = (transportProviderId: string) => ({
      requestedModel: 'gemini-3.5-flash', providerId: 'gemini',
      modelId: 'gemini-3.5-flash', transportProviderId, reason: 'exact' as const,
    });
    const result = await executePriorityAccountPlan({
      active: true,
      maxAttempts: 8,
      candidates: [
        { candidateRef: 'c1', accountRef: 'acct_primary', target: target('cloud-code') },
        { candidateRef: 'c2', accountRef: 'acct_secondary', target: target('antigravity') },
      ],
      prepare,
    }, 'req-1', { dispatch: generateDispatch });

    expect(result.kind).toBe('terminal');
    expect(prepare).not.toHaveBeenCalled();
  });

  it('rejects an over-budget candidate set before dispatch (T14 executor)', async () => {
    const prepare = vi.fn(async () => { throw new Error('must not prepare'); });
    const target = {
      requestedModel: 'gemini-3.5-flash', providerId: 'gemini',
      modelId: 'gemini-3.5-flash', transportProviderId: 'cloud-code', reason: 'exact' as const,
    };
    const result = await executePriorityAccountPlan({
      active: true,
      maxAttempts: 1,
      candidates: [
        { candidateRef: 'c1', accountRef: 'acct_primary', target },
        { candidateRef: 'c2', accountRef: 'acct_secondary', target },
      ],
      prepare,
    }, 'req-1', { dispatch: generateDispatch });

    expect(result.kind).toBe('terminal');
    expect(prepare).not.toHaveBeenCalled();
  });
});
