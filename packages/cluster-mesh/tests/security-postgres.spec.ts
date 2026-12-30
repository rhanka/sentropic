import { describe, expect, it, vi } from 'vitest';
import { createPostgresSecurityStore, type SecurityPgExecutor } from '../src/security/postgres.js';
import { securityOn } from './fixtures/security-stores.js';

const alice = { app: 'pages', account: 'alice' };
const suspension = { stepsMinutes: [5], rememberHours: 24 };
const time = '2026-12-29T10:00:00.000Z';
const strike = {
  id: '7', ...alice, at: new Date(time), ref: 'v1', reasons: [{ code: 'collects', line: 42 }],
  admitted_at: new Date(time), admission_id: 'one', trace: false,
  lifted_at: null, lifted_by: null, cancelled_at: new Date(time), cancelled_by: 'admin',
};

/** Shape of the SQL only. The shared suites run on real PostgreSQL when CM_PG_URL is given. */
const recording = (answer: (text: string) => readonly Record<string, unknown>[]) => {
  const statements: Parameters<SecurityPgExecutor['execute']>[0][] = [];
  const executor: SecurityPgExecutor = { execute: async (statement) => { statements.push(statement); return { rows: answer(statement.text) }; } };
  return { statements, store: createPostgresSecurityStore({ executor, schema: 'order' }) };
};

describe('security PostgreSQL store', () => {
  it('reads the strikes, with reasons as an object or as a text, and only the time when there is none', async () => {
    const read = (row: Record<string, unknown>) => recording(() => [{ now: new Date(time), ...row }]).store.strikes(alice);
    const known = { now: time, strikes: [{
      id: '7', at: time, admittedAt: time, admissionId: 'one', trace: false, ref: 'v1',
      reasons: strike.reasons, liftedAt: null, cancelledAt: time, liftedBy: null, cancelledBy: 'admin',
    }] };
    expect(await read(strike)).toEqual(known);
    expect(await read({ ...strike, reasons: JSON.stringify(strike.reasons) })).toEqual(known);
    expect(await read({ id: null, at: null })).toEqual({ now: time, strikes: [] });
  });

  it('returns the outcome and refusal times from one statement', async () => {
    const counted = recording(() => [{ admitted: true, now_at: time }]);
    expect(await counted.store.count({ ...alice, action: 'open' }, { perMinute: 5, perDay: 20 }, suspension)).toEqual({ admitted: true, now: time });
    expect(counted.statements).toHaveLength(1);
    const refused = recording(() => [{
      admitted: false, now_at: time, minute_start: time, minute_used: 5, hour_start: time, hour_used: '6', day_start: time, day_used: '9',
    }]);
    expect(await refused.store.count({ ...alice, action: 'open' }, { perMinute: 5, perDay: 20 }, suspension))
      .toEqual({ admitted: false, used: {
        now: time, minuteStart: time, minuteUsed: 5, hourStart: time, hourUsed: 6, dayStart: time, dayUsed: 9,
      } });
    expect(refused.statements).toHaveLength(1);
  });

  it('gives each parameter once and in order', async () => {
    const { statements, store } = recording(() => [{ now: time, now_at: time, id: null, admitted: true }]);
    await store.count({ ...alice, action: 'open' }, { perMinute: 5, perDay: 20 }, suspension);
    await store.addStrike(alice, { ref: 'v1', reasons: strike.reasons, admissionId: 'one', admittedAt: time }, suspension);
    await store.strikes(alice);
    await store.readSuspension(alice, { stepsMinutes: [5], rememberHours: 24 });
    await store.cancel(alice, 'v1', 'admin', { stepsMinutes: [5], rememberHours: 24 });
    await store.lift(alice, {
      from: {
        id: '7', at: time, admittedAt: time, admissionId: 'one', trace: false,
        ref: 'v1', reasons: strike.reasons, liftedAt: null, cancelledAt: null, liftedBy: null, cancelledBy: null,
      }, through: '7',
    }, 'admin');
    for (const { text, values } of statements) {
      const used = [...text.matchAll(/\$(\d+)/g)].map(([, number]) => Number(number));
      expect(used).toEqual(values.map((_, index) => index + 1));
      expect(text).toContain('"order".security_');
    }
    expect(statements).toHaveLength(6);
  });

  it('lets an error of the database through', async () => {
    const { store } = recording(() => { throw new Error('no answer'); });
    await expect(store.count({ ...alice, action: 'open' }, { perMinute: 5, perDay: 20 }, suspension)).rejects.toThrow('no answer');
    await expect(store.strikes(alice)).rejects.toThrow('no answer');
  });

  it('returns a retryable refusal after two seconds of executor silence', async () => {
    vi.useFakeTimers();
    try {
      let signal: AbortSignal | undefined;
      const store = createPostgresSecurityStore({ schema: 'order', executor: {
        execute(statement) {
          signal = statement.signal;
          return new Promise(() => {});
        },
      } });
      const reply = securityOn({ store, wait: async () => {} }).admit('open', 'alice');
      await vi.advanceTimersByTimeAsync(1999);
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(signal?.aborted).toBe(true);
      expect(await reply).toEqual({
        ok: false, refusal: { code: 'protection_unavailable', reasons: [], retryAt: null, retryAfterSeconds: 5 },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports read and administrator failures with a retryable refusal', async () => {
    const { store } = recording(() => { throw new Error('offline'); });
    const security = securityOn({ store, wait: async () => {} });
    const refusal = { code: 'protection_unavailable', retryAfterSeconds: 5 };
    expect(await security.status('alice')).toMatchObject(refusal);
    expect(await security.state('alice')).toMatchObject({ suspension: refusal, next: undefined });
    await expect(security.lift('alice', 'admin')).rejects.toMatchObject({ name: 'SecurityUnavailableError', refusal });
    await expect(security.cancel('alice', 'ref', 'admin')).rejects.toMatchObject({ name: 'SecurityUnavailableError', refusal });
  });

  it('refuses a schema that is not a plain name', () => {
    const executor = { execute: async () => ({ rows: [] }) };
    expect(() => createPostgresSecurityStore({ executor, schema: 'a; drop' })).toThrow('invalid schema');
  });
});
