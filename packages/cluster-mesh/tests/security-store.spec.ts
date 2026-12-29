import { expect, it } from 'vitest';
import { HOUR, MINUTE, onEachStore } from './fixtures/security-stores.js';

const alice = { app: 'pages', account: 'alice' };
const publish = { ...alice, action: 'publish' };

onEachStore('security store', (open) => {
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
