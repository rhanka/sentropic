import { describe, expect, it } from 'vitest';
import { InMemoryRoutePlanner } from '../src/route-planner.js';
import type { AccountServedEvent } from '../src/routing-contracts.js';
import { AccountRecoveryError } from '../src/route-account-failure.js';
import {
  ScriptedRouteDirectory, httpError, priorityPolicyOverride, prioritySubject,
  successResponse, terminalCount,
} from './fixtures/priority-executor.js';

const generateDispatch = (attempt: { generate: (r: never) => Promise<unknown> }) =>
  attempt.generate({ messages: [{ role: 'user', content: 'hi' }] } as never);

const run = async (directory: ScriptedRouteDirectory,
  extra: { onAccountServed?: (event: AccountServedEvent) => void } = {}) => {
  const planner = new InMemoryRoutePlanner({ directory });
  const routePlan = await planner.plan(prioritySubject(), {
    requestedModel: 'gemini-3.5-flash', policyOverride: priorityPolicyOverride,
  });
  return planner.executePriorityAccountPlan!(
    prioritySubject(), routePlan.planRef, 'req-1', { dispatch: generateDispatch, ...extra },
  );
};

const unauthorized = async (): Promise<never> => { throw httpError(401); };

describe('priority executor same-account recovery', () => {
  it('refreshes and replays on the primary after a 401 (T23, T41)', async () => {
    const directory = new ScriptedRouteDirectory();
    directory.generateBehaviors.set('acct_primary', [
      unauthorized, async () => successResponse('recovered-primary'),
    ]);
    const events: AccountServedEvent[] = [];

    const result = await run(directory, {
      onAccountServed: (event) => { events.push(event); },
    });

    expect(result).toMatchObject({ kind: 'served', accountId: 'acct_primary' });
    expect(directory.recoverCalls).toEqual(['acct_primary']);
    expect(events).toEqual([{ type: 'account-served', accountId: 'acct_primary' }]);
    expect(directory.records.map((r) => [r.accountRef, r.source])).toEqual([
      ['acct_primary', 'prepare'], ['acct_primary', 'recover'],
    ]);
    expect(directory.records[0]?.cancelled).toBe(1);
    expect(directory.records[0]?.outcomes).toEqual([]);
    expect(directory.records[1]?.completed).toBe(1);
    directory.records.forEach((record) => expect(terminalCount(record)).toBe(1));
  });

  it('records the definitive auth failure and advances after refresh refusal (T24)', async () => {
    const directory = new ScriptedRouteDirectory();
    directory.generateBehaviors.set('acct_primary', [unauthorized]);
    directory.recoverErrors.set('acct_primary', [
      new AccountRecoveryError('definitive', 'invalid_grant'),
    ]);

    const result = await run(directory);

    expect(result).toMatchObject({ kind: 'served', accountId: 'acct_secondary' });
    expect(directory.records[0]?.outcomes).toEqual([expect.objectContaining({
      reason: 'auth-failed', healthScope: 'account',
    })]);
    expect(directory.records[0]?.cancelled).toBe(0);
    directory.records.forEach((record) => expect(terminalCount(record)).toBe(1));
  });

  it('refuses a recovery replay on a superseded credential revision (T31 revision)', async () => {
    const directory = new ScriptedRouteDirectory();
    directory.staleRecoverRevisionFor.add('acct_primary');
    directory.generateBehaviors.set('acct_primary', [unauthorized]);

    const result = await run(directory);

    expect(result).toMatchObject({ kind: 'served', accountId: 'acct_secondary' });
    expect(directory.recoverCalls).toEqual(['acct_primary']);
    expect(directory.records.map((r) => [r.accountRef, r.source])).toEqual([
      ['acct_primary', 'prepare'], ['acct_primary', 'recover'], ['acct_secondary', 'prepare'],
    ]);
    expect(directory.records[1]?.cancelled).toBe(1);
    expect(directory.records[1]?.completed).toBe(0);
    directory.records.forEach((record) => expect(terminalCount(record)).toBe(1));
  });

  it('refuses a recovery replay when the port attests no revision (T31 revision required)', async () => {
    const directory = new ScriptedRouteDirectory();
    directory.omitRecoverRevisionFor.add('acct_primary');
    directory.generateBehaviors.set('acct_primary', [unauthorized]);

    const result = await run(directory);

    expect(result).toMatchObject({ kind: 'served', accountId: 'acct_secondary' });
    expect(directory.records.map((r) => [r.accountRef, r.source])).toEqual([
      ['acct_primary', 'prepare'], ['acct_primary', 'recover'], ['acct_secondary', 'prepare'],
    ]);
    expect(directory.records[1]?.cancelled).toBe(1);
    expect(directory.records[1]?.completed).toBe(0);
    directory.records.forEach((record) => expect(terminalCount(record)).toBe(1));
  });

  it('releases the failed acquisition before reacquiring the same account (T39 recovery)', async () => {
    const directory = new ScriptedRouteDirectory();
    directory.refuseConcurrentAcquisition = true;
    directory.generateBehaviors.set('acct_primary', [
      unauthorized, async () => successResponse('recovered-primary'),
    ]);

    const result = await run(directory);

    expect(result).toMatchObject({ kind: 'served', accountId: 'acct_primary' });
    expect(directory.records[0]?.deferred).toBe(true);
    expect(directory.records[0]?.cancelled).toBe(1);
    expect(directory.records[0]?.outcomes).toEqual([]);
    directory.records.forEach((record) => expect(terminalCount(record)).toBe(1));
  });

  it('advances after a transient refresh deferral without quarantine (T25)', async () => {
    const directory = new ScriptedRouteDirectory();
    directory.generateBehaviors.set('acct_primary', [unauthorized]);
    directory.recoverErrors.set('acct_primary', [
      new AccountRecoveryError('transient', 'refresh deferred'),
    ]);

    const result = await run(directory);

    expect(result).toMatchObject({ kind: 'served', accountId: 'acct_secondary' });
    expect(directory.records[0]?.outcomes).toEqual([]);
  });

  it('does not refresh twice when the replay is also rejected (T26)', async () => {
    const directory = new ScriptedRouteDirectory();
    directory.generateBehaviors.set('acct_primary', [unauthorized, unauthorized]);

    const result = await run(directory);

    expect(result).toMatchObject({ kind: 'served', accountId: 'acct_secondary' });
    expect(directory.recoverCalls).toEqual(['acct_primary']);
    expect(directory.records[1]?.outcomes).toEqual([expect.objectContaining({
      reason: 'auth-failed', healthScope: 'account',
    })]);
    directory.records.forEach((record) => expect(terminalCount(record)).toBe(1));
  });

  it('spends no recovery when preparation already refreshed (T28)', async () => {
    const directory = new ScriptedRouteDirectory();
    directory.refreshedDuringPrepare.add('acct_primary');
    directory.generateBehaviors.set('acct_primary', [unauthorized]);

    const result = await run(directory);

    expect(result).toMatchObject({ kind: 'served', accountId: 'acct_secondary' });
    expect(directory.recoverCalls).toEqual([]);
    expect(directory.records[0]?.outcomes).toEqual([expect.objectContaining({
      reason: 'auth-failed',
    })]);
  });

  it('fails closed when recovery reports the account removed (T30)', async () => {
    const directory = new ScriptedRouteDirectory();
    directory.generateBehaviors.set('acct_primary', [unauthorized]);
    directory.recoverErrors.set('acct_primary', [
      new AccountRecoveryError('removed', 'Account has been removed'),
    ]);

    const result = await run(directory);

    expect(result.kind).toBe('terminal');
    expect(directory.records.map((r) => r.accountRef)).toEqual(['acct_primary']);
  });

  it('refuses unsupported recovery configurations without replay (T45)', async () => {
    const directory = new ScriptedRouteDirectory();
    directory.generateBehaviors.set('acct_primary', [unauthorized]);
    directory.recoverErrors.set('acct_primary', [
      new AccountRecoveryError('unsupported', 'CLI-imported Muse seat'),
    ]);

    const result = await run(directory);

    expect(result.kind).toBe('terminal');
    expect(directory.records.map((r) => r.accountRef)).toEqual(['acct_primary']);
    expect(directory.records[0]?.cancelled).toBe(1);
  });

  it('does not charge the replay against the distinct-account budget (T38)', async () => {
    const directory = new ScriptedRouteDirectory();
    directory.generateBehaviors.set('acct_primary', [
      unauthorized,
      async () => { throw httpError(429); },
    ]);

    const result = await run(directory);

    // Three dispatches (401, replay 429, secondary) under maxAttempts 2:
    // the replay is recovery, not a third distinct-account attempt.
    expect(result).toMatchObject({ kind: 'served', accountId: 'acct_secondary' });
    expect(directory.recoverCalls).toEqual(['acct_primary']);
    expect(directory.records.map((r) => r.source)).toEqual([
      'prepare', 'recover', 'prepare',
    ]);
  });

  it('records the auth failure and skips recovery when the deferred release rejects (T39 release)', async () => {
    const directory = new ScriptedRouteDirectory();
    directory.releaseForRecoveryErrorsFor.add('acct_primary');
    directory.generateBehaviors.set('acct_primary', [
      unauthorized, async () => successResponse('recovered-primary'),
    ]);

    const result = await run(directory);

    // The failed acquisition was never released, so recovery must not run
    // against it (two live acquisitions); the auth failure is recorded
    // deterministically instead of being swallowed, and failover advances.
    expect(result).toMatchObject({ kind: 'served', accountId: 'acct_secondary' });
    expect(directory.recoverCalls).toEqual([]);
    expect(directory.records[0]?.outcomes).toEqual([expect.objectContaining({
      reason: 'auth-failed', healthScope: 'account',
    })]);
    directory.records.forEach((record) => expect(terminalCount(record)).toBe(1));
  });

  it('records auth-failed and advances when no recovery capability exists', async () => {
    const directory = new ScriptedRouteDirectory();
    (directory as { recoverSameAccountAttempt?: unknown }).recoverSameAccountAttempt = undefined;
    directory.generateBehaviors.set('acct_primary', [unauthorized]);

    const result = await run(directory);

    expect(result).toMatchObject({ kind: 'served', accountId: 'acct_secondary' });
    expect(directory.records[0]?.outcomes).toEqual([expect.objectContaining({
      reason: 'auth-failed',
    })]);
  });
});
