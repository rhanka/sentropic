import { expect, it } from 'vitest';
import { KEPT_MS, sharedReading } from '../../../src/workstation/conversation/adapters/shared-reading.js';

function setup() {
  let time = 0;
  const readings: { signal: AbortSignal; end: (value: string) => void; fail: (error: Error) => void }[] = [];
  const ask = sharedReading(signal => new Promise<string>((end, fail) => {
    readings.push({ signal, end, fail });
    signal.addEventListener('abort', () => fail(new Error('aborted')), { once: true });
  }), () => time);
  return { readings, ask, wait: (ms: number) => { time += ms; } };
}
const { signal } = new AbortController();
const turn = () => new Promise(resolve => setImmediate(resolve));

it('answers the questions of two seconds with one reading', async () => {
  const { readings, ask, wait } = setup();
  const both = Promise.all([ask(signal), ask(signal)]);
  await turn();
  readings[0]!.end('first');
  expect(await both).toEqual(['first', 'first']);
  wait(KEPT_MS - 1);
  expect(await ask(signal)).toBe('first');
  expect(readings).toHaveLength(1);
  wait(1);
  const next = ask(signal);
  await turn();
  readings[1]!.end('second');
  expect(await next).toBe('second');
});

it('never reads twice at a time, and does not join a reading that began too long ago', async () => {
  const { readings, ask, wait } = setup();
  const first = ask(signal);
  await turn();
  wait(KEPT_MS);
  const later = Promise.all([ask(signal), ask(signal)]);
  await turn();
  expect(readings).toHaveLength(1);
  readings[0]!.end('old');
  expect(await first).toBe('old');
  await turn();
  expect(readings).toHaveLength(2);
  readings[1]!.end('new');
  expect(await later).toEqual(['new', 'new']);
});

it('does not keep an error', async () => {
  const { readings, ask } = setup();
  const failed = expect(ask(signal)).rejects.toThrow('unreadable');
  await turn();
  readings[0]!.fail(new Error('unreadable'));
  await failed;
  const next = ask(signal);
  await turn();
  readings[1]!.end('good');
  expect(await next).toBe('good');
});

it('goes on without one reader, stops with the last one, and then reads again', async () => {
  const { readings, ask } = setup();
  const [one, two] = [new AbortController(), new AbortController()];
  const left = [one, two].map(({ signal }) => expect(ask(signal)).rejects.toThrow('left'));
  await turn();
  one.abort(new Error('left'));
  await left[0];
  expect(readings[0]!.signal.aborted).toBe(false);
  two.abort(new Error('left'));
  await left[1];
  expect(readings[0]!.signal.aborted).toBe(true);
  const next = ask(signal);
  await turn();
  readings[1]!.end('again');
  expect(await next).toBe('again');
  await expect(ask(one.signal)).rejects.toThrow('left');
  expect(readings).toHaveLength(2);
});
