import { describe, expect, it, vi } from 'vitest';
import { InMemoryRoutePlanner } from '../src/route-planner.js';
import { AccountTransportAcquireError } from '../src/account-transports.js';
import { RoutePlanError } from '../src/route-planner-state.js';
import {
  executePriorityAccountPlan,
  type PriorityAccountCandidate,
} from '../src/route-account-executor.js';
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

  it('terminates on a removal-barrier prepare failure by code, not message (T29 barrier)', async () => {
    const directory = new ScriptedRouteDirectory();
    directory.prepareErrors.set('acct_primary', [
      new AccountTransportAcquireError('Account acct_primary has been removed', 'account-removed'),
    ]);
    const planner = new InMemoryRoutePlanner({ directory });

    const result = await run(planner, await plan(planner));

    expect(result.kind).toBe('terminal');
    expect(directory.records).toEqual([]);
  });

  it('terminates on an owner-scope prepare failure by code (T29 scope)', async () => {
    const directory = new ScriptedRouteDirectory();
    directory.prepareErrors.set('acct_primary', [
      new AccountTransportAcquireError('Account belongs to another owner scope', 'scope-mismatch'),
    ]);
    const planner = new InMemoryRoutePlanner({ directory });

    const result = await run(planner, await plan(planner));

    expect(result.kind).toBe('terminal');
    expect(directory.records).toEqual([]);
  });

  it('advances past a benign acquire error whose message mentions removal (T29)', async () => {
    const directory = new ScriptedRouteDirectory();
    directory.prepareErrors.set('acct_primary', [
      new AccountTransportAcquireError('token refresh failed; account not removed', 'no_active_account'),
    ]);
    const planner = new InMemoryRoutePlanner({ directory });

    const result = await run(planner, await plan(planner));

    expect(result.kind).toBe('served');
    expect(directory.records.map((r) => r.accountRef)).toEqual(['acct_secondary']);
  });

  it('rejects a candidate set crossing owner scopes before dispatch (T13 owner)', async () => {
    const prepare = vi.fn(async () => { throw new Error('must not prepare'); });
    const target = {
      requestedModel: 'gemini-3.5-flash', providerId: 'gemini',
      modelId: 'gemini-3.5-flash', transportProviderId: 'cloud-code', reason: 'exact' as const,
    };
    const candidates = [
      { candidateRef: 'c1', accountRef: 'acct_primary', target, ownerScopeRef: 'user-a' },
      { candidateRef: 'c2', accountRef: 'acct_secondary', target, ownerScopeRef: 'user-b' },
    ] as unknown as PriorityAccountCandidate[];
    const result = await executePriorityAccountPlan({
      active: true, maxAttempts: 8, candidates, prepare,
    }, 'req-1', { dispatch: generateDispatch });

    expect(result.kind).toBe('terminal');
    expect(prepare).not.toHaveBeenCalled();
  });

  it('advances past an access-unavailable seat instead of terminating (T27 access)', async () => {
    const directory = new ScriptedRouteDirectory();
    directory.prepareErrors.set('acct_primary', [
      new AccountTransportAcquireError(
        'Seat acct_primary is access-unavailable; awaiting the next imported projection',
        'access-unavailable',
      ),
    ]);
    const planner = new InMemoryRoutePlanner({ directory });

    const result = await run(planner, await plan(planner));

    expect(result.kind).toBe('served');
    expect(directory.records.map((r) => r.accountRef)).toEqual(['acct_secondary']);
  });

  it('refuses active candidates that carry no owner scope (T13 scope required)', async () => {
    const prepare = vi.fn(async () => { throw new Error('must not prepare'); });
    const target = {
      requestedModel: 'gemini-3.5-flash', providerId: 'gemini',
      modelId: 'gemini-3.5-flash', transportProviderId: 'cloud-code', reason: 'exact' as const,
    };
    const result = await executePriorityAccountPlan({
      active: true, maxAttempts: 8,
      candidates: [
        { candidateRef: 'c1', accountRef: 'acct_primary', target },
        { candidateRef: 'c2', accountRef: 'acct_secondary', target },
      ],
      prepare,
    }, 'req-1', { dispatch: generateDispatch });

    expect(result.kind).toBe('terminal');
    expect(prepare).not.toHaveBeenCalled();
  });

  it('refuses to execute a stored plan under a foreign subject (T13 planner)', async () => {
    const directory = new ScriptedRouteDirectory();
    const planner = new InMemoryRoutePlanner({ directory });
    const routePlan = await plan(planner);
    const dispatch = vi.fn(generateDispatch);

    const result = await planner.executePriorityAccountPlan!(
      { principalRef: 'user-b', ownerScopeRef: 'user-b' },
      routePlan.planRef, 'req-1', { dispatch },
    );

    expect(result.kind).toBe('terminal');
    expect(dispatch).not.toHaveBeenCalled();
    expect(directory.records).toEqual([]);
  });

  it('does not dispatch when cancellation lands right after prepare (T36)', async () => {
    const directory = new ScriptedRouteDirectory();
    const controller = new AbortController();
    directory.prepareHook = () => { controller.abort(); };
    const planner = new InMemoryRoutePlanner({ directory });
    const dispatch = vi.fn(generateDispatch);

    const result = await planner.executePriorityAccountPlan!(
      prioritySubject(), (await plan(planner)).planRef, 'req-1', {
        dispatch, signal: controller.signal,
      },
    );

    expect(result).toMatchObject({
      kind: 'terminal', classification: { reason: 'cancelled' },
    });
    expect(dispatch).not.toHaveBeenCalled();
    expect(directory.records[0]?.cancelled).toBe(1);
    expect(directory.records[0]?.outcomes).toEqual([]);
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
