import { describe, expect, it, vi } from 'vitest';
import { InMemoryRoutePlanner } from '../src/route-planner.js';
import type { AccountServedEvent } from '../src/routing-contracts.js';
import {
  ScriptedRouteDirectory, httpError, priorityAccounts, priorityPolicyOverride,
  prioritySubject, successResponse, terminalCount,
} from './fixtures/priority-executor.js';

const generateDispatch = (attempt: { generate: (r: never) => Promise<unknown> }) =>
  attempt.generate({ messages: [{ role: 'user', content: 'hi' }] } as never);

const setup = (directory = new ScriptedRouteDirectory()) => {
  const planner = new InMemoryRoutePlanner({ directory });
  return { directory, planner };
};

const plan = (planner: InMemoryRoutePlanner) =>
  planner.plan(prioritySubject(), {
    requestedModel: 'gemini-3.5-flash', policyOverride: priorityPolicyOverride,
  });

const run = (
  planner: InMemoryRoutePlanner,
  routePlan: Awaited<ReturnType<typeof plan>>,
  dispatch: typeof generateDispatch = generateDispatch,
  extra: { onAccountServed?: (event: AccountServedEvent) => void } = {},
) => planner.executePriorityAccountPlan!(
  prioritySubject(), routePlan.planRef, 'req-1', { dispatch, ...extra },
);

describe('priority account executor', () => {
  it('serves from the secondary after a primary 429 in the same request (T16)', async () => {
    const { directory, planner } = setup();
    directory.generateBehaviors.set('acct_primary', [
      async () => { throw httpError(429, { retryAfterMs: 5_000 }); },
    ]);
    directory.generateBehaviors.set('acct_secondary', [
      async () => successResponse('from-secondary'),
    ]);
    const events: AccountServedEvent[] = [];
    const result = await run(planner, await plan(planner), generateDispatch, {
      onAccountServed: (event) => { events.push(event); },
    });

    expect(result.kind).toBe('served');
    if (result.kind === 'served') {
      expect(result.accountId).toBe('acct_secondary');
      expect((result.value as { text: string }).text).toBe('from-secondary');
    }
    expect(events).toEqual([{ type: 'account-served', accountId: 'acct_secondary' }]);
    expect(directory.records).toHaveLength(2);
    expect(directory.records[0]?.outcomes).toEqual([expect.objectContaining({
      reason: 'rate-limited', healthScope: 'account', retryAfterMs: 5_000,
    })]);
    expect(directory.records[1]?.completed).toBe(1);
    directory.records.forEach((record) => expect(terminalCount(record)).toBe(1));
  });

  it('reports accounts-exhausted when every account is rate limited (T22)', async () => {
    const { directory, planner } = setup();
    directory.generateBehaviors.set('acct_primary', [
      async () => { throw httpError(429, { retryAfterMs: 1_000 }); },
    ]);
    directory.generateBehaviors.set('acct_secondary', [
      async () => { throw httpError(429, { retryAfterMs: 2_000 }); },
    ]);

    const result = await run(planner, await plan(planner));

    expect(result).toMatchObject({
      kind: 'accounts-exhausted',
      classification: { reason: 'rate-limited', retryAfterMs: 2_000 },
    });
    directory.records.forEach((record) => expect(terminalCount(record)).toBe(1));
  });

  it('terminates on an unknown 403 without quarantining the account (T19)', async () => {
    const { directory, planner } = setup();
    directory.generateBehaviors.set('acct_primary', [
      async () => { throw httpError(403, { code: 'AUTHENTICATION_FAILED' }); },
    ]);

    const result = await run(planner, await plan(planner));

    expect(result).toMatchObject({
      kind: 'terminal',
      classification: { reason: 'permission-denied', retryable: false, healthScope: 'route' },
    });
    expect(directory.records.map((r) => r.accountRef)).toEqual(['acct_primary']);
    expect(directory.records[0]?.outcomes).toEqual([expect.objectContaining({
      reason: 'permission-denied', healthScope: 'route',
    })]);
    expect(terminalCount(directory.records[0]!)).toBe(1);
  });

  it('terminates on request 4xx and refusals without rotation (T32, T33)', async () => {
    for (const status of [400, 408, 425]) {
      const { directory, planner } = setup();
      directory.generateBehaviors.set('acct_primary', [
        async () => { throw httpError(status); },
      ]);
      const result = await run(planner, await plan(planner));
      expect(result.kind).toBe('terminal');
      expect(directory.records.map((r) => r.accountRef)).toEqual(['acct_primary']);
    }
    const { directory, planner } = setup();
    directory.generateBehaviors.set('acct_primary', [
      async () => { throw httpError(429, { code: 'content_refusal', retryAfterMs: 1_000 }); },
    ]);
    const refusalResult = await run(planner, await plan(planner));
    expect(refusalResult.kind).toBe('terminal');
    expect(directory.records.map((r) => r.accountRef)).toEqual(['acct_primary']);
    directory.records.forEach((record) => expect(terminalCount(record)).toBe(1));
  });

  it('returns provider-failure on 5xx without preparing the secondary (T37)', async () => {
    const { directory, planner } = setup();
    directory.generateBehaviors.set('acct_primary', [
      async () => { throw httpError(503); },
    ]);

    const result = await run(planner, await plan(planner));

    expect(result).toMatchObject({
      kind: 'provider-failure',
      classification: { reason: 'provider-5xx', healthScope: 'provider-model' },
    });
    expect(directory.records.map((r) => r.accountRef)).toEqual(['acct_primary']);
    expect(terminalCount(directory.records[0]!)).toBe(1);
  });

  it('returns legacy without dispatch for a non-priority plan (T01)', async () => {
    const { planner } = setup();
    const routePlan = await planner.plan(prioritySubject(), {
      requestedModel: 'gemini-3.5-flash',
    });
    const dispatch = vi.fn(generateDispatch);

    const result = await run(planner, routePlan, dispatch);

    expect(result.kind).toBe('legacy');
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('returns legacy for a single configured account under priority policy (T02)', async () => {
    const directory = new ScriptedRouteDirectory(priorityAccounts().slice(0, 1));
    const planner = new InMemoryRoutePlanner({ directory });
    const dispatch = vi.fn(generateDispatch);

    const result = await run(planner, await plan(planner), dispatch);

    expect(result.kind).toBe('legacy');
    expect(dispatch).not.toHaveBeenCalled();
  });
});
