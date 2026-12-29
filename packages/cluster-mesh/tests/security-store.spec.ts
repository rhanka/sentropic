import { expect, it } from 'vitest';
import { HOUR, memoryWorld, MINUTE, onEachStore, onPostgres, securityOn } from './fixtures/security-stores.js';

const alice = { app: 'pages', account: 'alice' };
const publish = { ...alice, action: 'publish' };

onEachStore('security store', (open) => {
  it.each([{ perMinute: 0, perDay: 2 }, { perMinute: 1, perDay: 0 }])('refuses the first use for %j', async (limits) => {
    const { store, wait } = open();
    expect(await store.count(publish, limits)).toMatchObject({ minuteUsed: 0, dayUsed: 0 });
    await wait(MINUTE / 2);
    expect(await store.count(publish, { perMinute: 1, perDay: 2 })).toBeNull();
    await wait(MINUTE / 2);
    expect(await store.count(publish, { perMinute: 1, perDay: 2 })).toMatchObject({ minuteUsed: 1, dayUsed: 1 });
  });

  it('never passes a limit when 100 calls come together', async () => {
    const { store } = open();
    const answers = await Promise.all(Array.from({ length: 100 }, () => store.count(publish, { perMinute: 10, perDay: 200 })));
    expect(answers.filter((answer) => answer === null)).toHaveLength(10);
    expect(await store.count(publish, { perMinute: 10, perDay: 200 })).toMatchObject({ minuteUsed: 10, dayUsed: 10 });
  });

  it('starts the minute and the day again, each at its own time', async () => {
    const { store, wait } = open();
    const limits = { perMinute: 1, perDay: 2 };
    expect(await store.count(publish, limits)).toBeNull();
    const first = (await store.count(publish, limits))!;
    expect(first.minuteStart).toBe(first.dayStart);
    await wait(MINUTE);
    expect(await store.count(publish, limits)).toBeNull();
    const second = (await store.count(publish, limits))!;
    expect(second).toMatchObject({ minuteUsed: 1, dayUsed: 2 });
    expect(Date.parse(second.minuteStart) - Date.parse(second.dayStart)).toBeGreaterThanOrEqual(MINUTE);
    await wait(24 * HOUR);
    expect(await store.count(publish, limits)).toBeNull();
    expect(await store.count(publish, limits)).toMatchObject({ minuteUsed: 1, dayUsed: 1 });
  });
});

onPostgres('security store on two connections', (open) => {
  it('shares one count and one list of strikes', async () => {
    const { store, twin } = open();
    const limits = { perMinute: 10, perDay: 200 };
    const answers = await Promise.all(Array.from({ length: 40 }, (_, index) => (index % 2 ? store : twin).count(publish, limits)));
    expect(answers.filter((answer) => answer === null)).toHaveLength(10);
    await store.addStrike(alice, { ref: 'v1', reasons: [{ code: 'collects', line: 42 }] });
    expect((await twin.strikes(alice)).strikes).toMatchObject([{ ref: 'v1', reasons: [{ code: 'collects', line: 42 }], liftedAt: null }]);
  });

  it('keeps the first lift time', async () => {
    const { store, twin, wait } = open();
    await store.addStrike(alice, { ref: 'v1', reasons: [] });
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
        await world.twin.addStrike(alice, { ref: 'later', reasons: [{ code: 'later' }] });
        await world.store.lift(account, range, by);
      },
    } }, { suspension: { stepsMinutes: [1] } });
    await security.strike('alice', { ref: 'first', reasons: [] });
    await security.lift('alice', 'admin');
    expect(await security.status('alice')).toMatchObject({ code: 'administrator_required', reasons: [{ code: 'later' }] });
  });
});

it('orders memory strikes by time and compares lift bounds as instants', async () => {
  const { store, wait } = memoryWorld();
  await store.addStrike(alice, { ref: 'first written', reasons: [] });
  await wait(-MINUTE);
  await store.addStrike(alice, { ref: 'second written', reasons: [] });
  const { strikes: [earlier, later] } = await store.strikes(alice);
  expect([earlier?.ref, later?.ref]).toEqual(['second written', 'first written']);
  await wait(MINUTE);
  await store.lift(alice, { from: { ...earlier!, at: earlier!.at.replace('.000Z', 'Z') }, through: earlier!.id }, 'admin');
  expect((await store.strikes(alice)).strikes.map(({ liftedAt }) => liftedAt !== null)).toEqual([true, true]);
});
