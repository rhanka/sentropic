import { describe, expect, it } from 'vitest';
import { InMemoryRoutePlanner } from '../src/route-planner.js';
import type { AccountServedEvent } from '../src/routing-contracts.js';
import {
  ScriptedRouteDirectory, httpError, priorityPolicyOverride, prioritySubject,
  terminalCount,
} from './fixtures/priority-executor.js';

const generateDispatch = (attempt: { generate: (r: never) => Promise<unknown> }) =>
  attempt.generate({ messages: [{ role: 'user', content: 'hi' }] } as never);

const run = async (directory: ScriptedRouteDirectory,
  onAccountServed?: (event: AccountServedEvent) => void | Promise<void>) => {
  const planner = new InMemoryRoutePlanner({ directory });
  const routePlan = await planner.plan(prioritySubject(), {
    requestedModel: 'gemini-3.5-flash', policyOverride: priorityPolicyOverride,
  });
  return planner.executePriorityAccountPlan!(
    prioritySubject(), routePlan.planRef, 'req-1',
    { dispatch: generateDispatch, onAccountServed },
  );
};

describe('account-served event', () => {
  it('emits exactly the redacted payload for the secondary (T40)', async () => {
    const directory = new ScriptedRouteDirectory();
    directory.generateBehaviors.set('acct_primary', [
      async () => { throw httpError(429); },
    ]);
    const events: AccountServedEvent[] = [];

    const result = await run(directory, (event) => { events.push(event); });

    expect(result).toMatchObject({ kind: 'served', accountId: 'acct_secondary' });
    expect(events).toHaveLength(1);
    expect(Object.keys(events[0]!).sort()).toEqual(['accountId', 'type']);
    expect(events[0]).toEqual({ type: 'account-served', accountId: 'acct_secondary' });
  });

  it('emits the primary after a successful recovery replay (T41)', async () => {
    const directory = new ScriptedRouteDirectory();
    directory.generateBehaviors.set('acct_primary', [
      async () => { throw httpError(401); },
    ]);
    const events: AccountServedEvent[] = [];

    const result = await run(directory, (event) => { events.push(event); });

    expect(result).toMatchObject({ kind: 'served', accountId: 'acct_primary' });
    expect(events).toEqual([{ type: 'account-served', accountId: 'acct_primary' }]);
  });

  it('emits only type and accountId even when the attempt carries secrets (T42)', async () => {
    const directory = new ScriptedRouteDirectory();
    directory.sensitiveFor.add('acct_primary');
    const events: AccountServedEvent[] = [];

    const result = await run(directory, (event) => { events.push(event); });

    expect(result).toMatchObject({ kind: 'served', accountId: 'acct_primary' });
    expect(events).toEqual([{ type: 'account-served', accountId: 'acct_primary' }]);
    expect(Object.keys(events[0]!).sort()).toEqual(['accountId', 'type']);
    const serialized = JSON.stringify(events[0]);
    expect(serialized).not.toContain('tok-secret-123');
    expect(serialized).not.toContain('seat@example.com');
    expect(serialized).not.toContain('Primary seat');
  });

  it('keeps the served result when the observer throws (T43)', async () => {
    const directory = new ScriptedRouteDirectory();

    const result = await run(directory, () => { throw new Error('observer down'); });

    expect(result).toMatchObject({ kind: 'served', accountId: 'acct_primary' });
    expect(directory.records).toHaveLength(1);
    expect(terminalCount(directory.records[0]!)).toBe(1);
    expect(directory.records[0]?.completed).toBe(1);
  });

  it('keeps the served result when the observer rejects (T43)', async () => {
    const directory = new ScriptedRouteDirectory();

    const result = await run(directory, async () => { throw new Error('observer down'); });

    expect(result).toMatchObject({ kind: 'served', accountId: 'acct_primary' });
    expect(directory.records).toHaveLength(1);
    expect(directory.records[0]?.completed).toBe(1);
  });
});
