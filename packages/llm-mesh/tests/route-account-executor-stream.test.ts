import { describe, expect, it } from 'vitest';
import { InMemoryRoutePlanner } from '../src/route-planner.js';
import type { AccountServedEvent } from '../src/routing-contracts.js';
import {
  ScriptedRouteDirectory, httpError, priorityPolicyOverride, prioritySubject,
  terminalCount,
} from './fixtures/priority-executor.js';

const streamDispatch = (attempt: { stream: (r: never) => Promise<unknown> }) =>
  attempt.stream({ messages: [{ role: 'user', content: 'hi' }] } as never);

const eventStream = (text: string) => (async function* () {
  yield { type: 'text-delta', data: { text } };
  yield { type: 'done', data: {} };
})();

const setup = async (directory: ScriptedRouteDirectory,
  extra: {
    onAccountServed?: (event: AccountServedEvent) => void;
    signal?: AbortSignal;
  } = {}) => {
  const planner = new InMemoryRoutePlanner({ directory });
  const routePlan = await planner.plan(prioritySubject(), {
    requestedModel: 'gemini-3.5-flash', policyOverride: priorityPolicyOverride,
  });
  return planner.executePriorityAccountPlan!(
    prioritySubject(), routePlan.planRef, 'req-1',
    { dispatch: streamDispatch, ...extra },
  );
};

const drain = async (value: unknown): Promise<unknown[]> => {
  const events: unknown[] = [];
  for await (const event of value as AsyncIterable<unknown>) events.push(event);
  return events;
};

describe('priority executor streams and cancellation', () => {
  it('rotates after a pre-commit stream 429 (T34)', async () => {
    const directory = new ScriptedRouteDirectory();
    directory.streamBehaviors.set('acct_primary', [
      async function* () { throw httpError(429, { retryAfterMs: 1_000 }); },
    ]);
    directory.streamBehaviors.set('acct_secondary', [
      () => eventStream('secondary'),
    ]);
    const events: AccountServedEvent[] = [];

    const result = await setup(directory, {
      onAccountServed: (event) => { events.push(event); },
    });

    expect(result.kind).toBe('served');
    if (result.kind === 'served') {
      expect(result.accountId).toBe('acct_secondary');
      expect((await drain(result.value)).length).toBeGreaterThan(0);
    }
    expect(events).toEqual([{ type: 'account-served', accountId: 'acct_secondary' }]);
    expect(directory.records[0]?.outcomes).toEqual([expect.objectContaining({
      reason: 'rate-limited', healthScope: 'account',
    })]);
    expect(directory.records[0]?.committed).toBe(0);
    directory.records.forEach((record) => expect(terminalCount(record)).toBe(1));
  });

  it('never retries after the first stream event commits (T35)', async () => {
    const directory = new ScriptedRouteDirectory();
    directory.streamBehaviors.set('acct_primary', [
      async function* () {
        yield { type: 'text-delta', data: { text: 'partial' } };
        throw httpError(429, { retryAfterMs: 1_000 });
      },
    ]);
    const events: AccountServedEvent[] = [];

    const result = await setup(directory, {
      onAccountServed: (event) => { events.push(event); },
    });

    expect(result.kind).toBe('served');
    // The served event fires at commitment, before the rest is consumed.
    expect(events).toEqual([{ type: 'account-served', accountId: 'acct_primary' }]);
    if (result.kind === 'served') {
      await expect(drain(result.value)).rejects.toMatchObject({ status: 429 });
    }
    expect(directory.records.map((r) => r.accountRef)).toEqual(['acct_primary']);
    expect(directory.records[0]?.committed).toBeGreaterThanOrEqual(1);
    expect(directory.records[0]?.outcomes).toEqual([expect.objectContaining({
      reason: 'rate-limited', committed: true,
    })]);
    expect(terminalCount(directory.records[0]!)).toBe(1);
  });

  it('keeps a non-quota first-event stream error on the served path without rotating', async () => {
    const directory = new ScriptedRouteDirectory();
    // A typed refusal the transport already recorded: only quota evidence
    // may be pulled ahead of commitment, every other first-event error
    // stays on the pre-existing served/in-stream path.
    const refusal = {
      type: 'error', data: { code: 'http_error', statusCode: 400, message: 'bad request' },
    };
    directory.streamBehaviors.set('acct_primary', [
      () => (async function* () { yield refusal; })(),
    ]);
    directory.streamBehaviors.set('acct_secondary', [
      () => eventStream('secondary'),
    ]);
    const events: AccountServedEvent[] = [];

    const result = await setup(directory, {
      onAccountServed: (event) => { events.push(event); },
    });

    expect(result).toMatchObject({ kind: 'served', accountId: 'acct_primary' });
    if (result.kind === 'served') expect(await drain(result.value)).toEqual([refusal]);
    expect(events).toEqual([{ type: 'account-served', accountId: 'acct_primary' }]);
    expect(directory.records.map((record) => record.accountRef)).toEqual(['acct_primary']);
    // The executor neither classifies nor rotates on the frame: the
    // transport's own recorder owns that refusal.
    expect(directory.records[0]?.outcomes).toEqual([]);
    expect(directory.records[0]?.committed).toBe(1);
    expect(directory.records[0]?.completed).toBe(1);
    expect(terminalCount(directory.records[0]!)).toBe(1);
  });

  it('does not spend auth recovery on an in-stream auth error event', async () => {
    const directory = new ScriptedRouteDirectory();
    directory.streamBehaviors.set('acct_primary', [
      () => (async function* () {
        yield { type: 'error', data: { code: 'auth_failed', statusCode: 401, message: 'expired' } };
      })(),
    ]);
    const events: AccountServedEvent[] = [];

    const result = await setup(directory, {
      onAccountServed: (event) => { events.push(event); },
    });

    expect(result).toMatchObject({ kind: 'served', accountId: 'acct_primary' });
    if (result.kind === 'served') await drain(result.value);
    // Genuine auth recovery stays reserved for a thrown dispatch rejection
    // (T23/T41): an error frame already on the wire keeps its previous
    // served behaviour instead of triggering a replay.
    expect(directory.recoverCalls).toEqual([]);
    expect(directory.records[0]?.outcomes).toEqual([]);
    expect(events).toEqual([{ type: 'account-served', accountId: 'acct_primary' }]);
  });

  it('keeps a quota error event that arrives after commitment on the served stream', async () => {
    const directory = new ScriptedRouteDirectory();
    const quotaEvent = {
      type: 'error', data: { code: 'rate_limited', statusCode: 429, retryAfterMs: 1_000 },
    };
    directory.streamBehaviors.set('acct_primary', [
      () => (async function* () {
        yield { type: 'text-delta', data: { text: 'partial' } };
        yield quotaEvent;
      })(),
    ]);
    directory.streamBehaviors.set('acct_secondary', [
      () => eventStream('secondary'),
    ]);
    const events: AccountServedEvent[] = [];

    const result = await setup(directory, {
      onAccountServed: (event) => { events.push(event); },
    });

    // Bytes are already with the client: no rotation, no replay, and the
    // frame is delivered as-is on the committed stream.
    expect(result).toMatchObject({ kind: 'served', accountId: 'acct_primary' });
    if (result.kind === 'served') {
      expect(await drain(result.value)).toEqual([
        { type: 'text-delta', data: { text: 'partial' } },
        quotaEvent,
      ]);
    }
    expect(events).toEqual([{ type: 'account-served', accountId: 'acct_primary' }]);
    expect(directory.records.map((record) => record.accountRef)).toEqual(['acct_primary']);
    expect(directory.records[0]?.outcomes).toEqual([]);
    expect(directory.records[0]?.committed).toBeGreaterThanOrEqual(1);
    expect(directory.records[0]?.completed).toBe(1);
    expect(terminalCount(directory.records[0]!)).toBe(1);
  });

  it('releases an abandoned stream once, without suppressing the account (T39)', async () => {
    const directory = new ScriptedRouteDirectory();
    directory.streamBehaviors.set('acct_primary', [
      async function* () {
        yield { type: 'text-delta', data: { text: 'one' } };
        yield { type: 'text-delta', data: { text: 'two' } };
      },
      () => eventStream('again'),
    ]);
    const planner = new InMemoryRoutePlanner({ directory });
    const runOnce = async (requestId: string) => {
      const routePlan = await planner.plan(prioritySubject(), {
        requestedModel: 'gemini-3.5-flash', policyOverride: priorityPolicyOverride,
      });
      return planner.executePriorityAccountPlan!(
        prioritySubject(), routePlan.planRef, requestId, { dispatch: streamDispatch },
      );
    };

    const result = await runOnce('req-1');

    expect(result).toMatchObject({ kind: 'served', accountId: 'acct_primary' });
    if (result.kind === 'served') {
      const iterator = (result.value as AsyncIterable<unknown>)[Symbol.asyncIterator]();
      await iterator.next();
      await iterator.return?.();
      await iterator.next();
    }
    // One cancellation convention everywhere: release, never an outcome.
    expect(directory.records[0]?.outcomes).toEqual([]);
    expect(directory.records[0]?.completed).toBe(0);
    expect(directory.records[0]?.cancelled).toBe(1);
    expect(terminalCount(directory.records[0]!)).toBe(1);

    const second = await runOnce('req-2');
    expect(second).toMatchObject({ kind: 'served', accountId: 'acct_primary' });
    if (second.kind === 'served') await drain(second.value);
  });

  it('completes an empty stream successfully', async () => {
    const directory = new ScriptedRouteDirectory();
    directory.streamBehaviors.set('acct_primary', [
      async function* () { /* empty */ },
    ]);

    const result = await setup(directory);

    expect(result).toMatchObject({ kind: 'served', accountId: 'acct_primary' });
    if (result.kind === 'served') await drain(result.value);
    expect(directory.records[0]?.completed).toBe(1);
  });

  it('cancels without replay when aborted during recovery (T36)', async () => {
    const directory = new ScriptedRouteDirectory();
    const controller = new AbortController();
    directory.recoverHook = () => { controller.abort(); };
    directory.generateBehaviors.set('acct_primary', [
      async () => { throw httpError(401); },
      async () => { throw new Error('must not replay'); },
    ]);
    const planner = new InMemoryRoutePlanner({ directory });
    const routePlan = await planner.plan(prioritySubject(), {
      requestedModel: 'gemini-3.5-flash', policyOverride: priorityPolicyOverride,
    });

    const result = await planner.executePriorityAccountPlan!(
      prioritySubject(), routePlan.planRef, 'req-1', {
        dispatch: (attempt) => attempt.generate(
          { messages: [{ role: 'user', content: 'hi' }] } as never,
        ),
        signal: controller.signal,
      },
    );

    expect(result).toMatchObject({
      kind: 'terminal', classification: { reason: 'cancelled' },
    });
    expect(directory.recoverCalls).toEqual(['acct_primary']);
    directory.records.forEach((record) => expect(terminalCount(record)).toBe(1));
  });

  it('does not prepare anything when already aborted (T36)', async () => {
    const directory = new ScriptedRouteDirectory();
    const controller = new AbortController();
    controller.abort();

    const result = await setup(directory, { signal: controller.signal });

    expect(result).toMatchObject({
      kind: 'terminal', classification: { reason: 'cancelled' },
    });
    expect(directory.records).toEqual([]);
  });
});
