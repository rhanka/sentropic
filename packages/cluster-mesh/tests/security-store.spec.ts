import { expect, it } from 'vitest';
import type { Reason, SecurityStore } from '../src/security/contract.js';
import { HOUR, memoryWorld, MINUTE, onEachStore, onPostgres, permitFor, securityOn } from './fixtures/security-stores.js';

const alice = { app: 'pages', account: 'alice' };
const publish = { ...alice, action: 'publish' };
const suspension = { stepsMinutes: [5], rememberHours: 24 };
const writeBad = async (store: SecurityStore, ref: string, reasons: Reason[] = [], settings = suspension) => {
  const { now } = await store.strikes(alice);
  await store.addStrike(alice, { ref, reasons, admissionId: crypto.randomUUID(), admittedAt: now }, settings);
};

onEachStore('security store', (open) => {
  it.each([{ perMinute: 0, perDay: 2 }, { perMinute: 1, perDay: 0 }])('refuses the first use for %j', async (limits) => {
    const { store, wait } = open();
    expect(await store.count(publish, limits, suspension)).toMatchObject({ used: { minuteUsed: 0, dayUsed: 0 } });
    await wait(MINUTE / 2);
    expect(await store.count(publish, { perMinute: 1, perDay: 2 }, suspension)).toMatchObject({ admitted: true });
    await wait(MINUTE / 2);
    expect(await store.count(publish, { perMinute: 1, perDay: 2 }, suspension)).toMatchObject({ used: { minuteUsed: 1, dayUsed: 1 } });
  });

  it('never passes a limit when 100 calls come together', async () => {
    const { store } = open();
    const answers = await Promise.all(Array.from({ length: 100 }, () => store.count(publish, { perMinute: 10, perDay: 200 }, suspension)));
    expect(answers.filter((answer) => answer.admitted)).toHaveLength(10);
    expect(await store.count(publish, { perMinute: 10, perDay: 200 }, suspension)).toMatchObject({ used: { minuteUsed: 10, dayUsed: 10 } });
  });

  it('starts the minute and the day again, each at its own time', async () => {
    const { store, wait } = open();
    const limits = { perMinute: 1, perDay: 2 };
    expect(await store.count(publish, limits, suspension)).toMatchObject({ admitted: true });
    const first = await store.count(publish, limits, suspension);
    if (first.admitted || !('used' in first)) throw new Error('expected a quota refusal');
    expect(first.used.minuteStart).toBe(first.used.dayStart);
    await wait(MINUTE);
    expect(await store.count(publish, limits, suspension)).toMatchObject({ admitted: true });
    const second = await store.count(publish, limits, suspension);
    if (second.admitted || !('used' in second)) throw new Error('expected a quota refusal');
    expect(second).toMatchObject({ used: { minuteUsed: 1, dayUsed: 2 } });
    expect(Date.parse(second.used.minuteStart) - Date.parse(second.used.dayStart)).toBeGreaterThanOrEqual(MINUTE);
    await wait(24 * HOUR);
    expect(await store.count(publish, limits, suspension)).toMatchObject({ admitted: true });
    expect(await store.count(publish, limits, suspension)).toMatchObject({ used: { minuteUsed: 1, dayUsed: 1 } });
  });

  it('reports expired windows as empty while the day is full', async () => {
    const { store, wait } = open();
    const limits = { perMinute: 1, perHour: 1, perDay: 1 };
    const admitted = await store.count(publish, limits, suspension);
    if (!admitted.admitted) throw new Error('expected admission');
    const now = new Date(Date.parse(admitted.now) + HOUR).toISOString();
    await wait(HOUR);
    expect(await store.count(publish, limits, suspension)).toEqual({
      admitted: false, used: { now, minuteStart: now, minuteUsed: 0, hourStart: now, hourUsed: 0, dayStart: admitted.now, dayUsed: 1 },
    });
  });
});

onPostgres('security store on two connections', (open) => {
  it('records simultaneous reports from separate connections as one step', async () => {
    const world = open();
    const first = securityOn(world);
    const second = securityOn({ ...world, store: world.twin });
    const permits = await Promise.all([permitFor(first), permitFor(second)]);
    await Promise.all([
      first.strike(permits[0]!, { ref: 'first', reasons: [] }),
      second.strike(permits[1]!, { ref: 'second', reasons: [] }),
    ]);
    expect((await world.store.strikes(alice)).strikes.map(({ trace }) => trace)).toEqual([false, true]);
    await world.wait(5 * MINUTE);
    expect(await second.state('alice')).toEqual({ suspension: undefined, next: { minutes: 15 } });
  });

  it('shares one count and one list of strikes', async () => {
    const { store, twin } = open();
    const limits = { perMinute: 10, perDay: 200 };
    const answers = await Promise.all(Array.from({ length: 40 }, (_, index) => (index % 2 ? store : twin).count(publish, limits, suspension)));
    expect(answers.filter((answer) => answer.admitted)).toHaveLength(10);
    await writeBad(store, 'v1', [{ code: 'collects', line: 42 }]);
    expect((await twin.strikes(alice)).strikes).toMatchObject([{ ref: 'v1', reasons: [{ code: 'collects', line: 42 }], liftedAt: null }]);
  });

  it('keeps the first lift time', async () => {
    const { store, twin, wait } = open();
    await writeBad(store, 'v1');
    const { strikes: [first] } = await store.strikes(alice);
    const range = { from: first!, through: first!.id };
    await store.lift(alice, range, 'first');
    await wait(MINUTE);
    const { strikes } = await store.strikes(alice);
    await twin.lift(alice, range, 'second');
    expect((await store.strikes(alice)).strikes).toEqual(strikes);
    expect(strikes[0]!.liftedAt).not.toBeNull();
  });

  it('leaves the next strike in force when a lift overlaps a write on another connection', async () => {
    const world = open();
    const security = securityOn({ ...world, store: {
      ...world.store,
      async lift(account, range, by) {
        await world.wait(MINUTE);
        await writeBad(world.twin, 'later', [{ code: 'later' }], { ...suspension, stepsMinutes: [1] });
        await world.store.lift(account, range, by);
      },
    } }, { suspension: { stepsMinutes: [1] } });
    await security.strike(await permitFor(security), { ref: 'first', reasons: [] });
    await security.lift('alice', 'admin');
    expect(await security.status('alice')).toMatchObject({ code: 'administrator_required', reasons: [{ code: 'later' }] });
  });
});

it('orders memory strikes by time and compares lift bounds as instants', async () => {
  const { store, wait } = memoryWorld();
  await writeBad(store, 'first written');
  await wait(-MINUTE);
  await writeBad(store, 'second written');
  const { strikes: [earlier, later] } = await store.strikes(alice);
  expect([earlier?.ref, later?.ref]).toEqual(['second written', 'first written']);
  await wait(MINUTE);
  await store.lift(alice, { from: { ...earlier!, at: earlier!.at.replace('.000Z', 'Z') }, through: earlier!.id }, 'admin');
  expect((await store.strikes(alice)).strikes.map(({ liftedAt }) => liftedAt !== null)).toEqual([true, true]);
});
