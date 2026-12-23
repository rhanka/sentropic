import { describe, expect, it } from 'vitest';
import { validateTrunkRecord } from '../../../src/trunk/records.js';
import { trunkRecordJcsBytes } from '../../../src/trunk/wire.js';
import { shared, until } from './broker.js';
import { wait } from './reader.js';

describe('catalogue heading', () => {
  it('sends only the chosen workstation name once per watch, independently of live chat', async () => {
    const { broker, where, client } = await shared(false, 'Session name', undefined, 'Atelier bleu');
    const names = () => broker.of('x-workstation-name');
    await until(() => names().length === 1);
    expect(names()).toEqual([{ v: 1, t: 'x-workstation-name', ch: 0, s: expect.any(Number), name: 'Atelier bleu' }]);
    expect(validateTrunkRecord(names()[0]).ok).toBe(true);
    broker.say({ t: 'watch.start', ch: 1 });
    await wait(60);
    expect(names()).toHaveLength(1);
    for (const name of [undefined, 'Blue Studio', 'Blue Studio\n', 'Blue\u0085Studio', 'Blue\u2028Studio',
      'Blue\u202eStudio', 'a'.repeat(32), 'x'.repeat(80), 'person@example.org', '10.0.0.1', 'office.local',
      'https://user:secret@host', 'sk-live-access-token', 'Bearer PRIVATE', 'a secret passphrase']) {
      broker.say({ t: 'watch.stop', ch: 1 });
      if (name) where.env.SENTROPIC_WORKSTATION_NAME = name;
      else delete where.env.SENTROPIC_WORKSTATION_NAME;
      broker.say({ t: 'watch.start', ch: 1 });
      if (name === 'Blue Studio') await until(() => names().length === 2);
      else await wait(10);
    }
    expect(names().map(item => item.name)).toEqual(['Atelier bleu', 'Blue Studio']);
    expect(client.getState()).toBe('ready');
  });
});

const credit = { t: 'credit', ch: 2, receivedThroughSeq: 0, receivedThroughBytes: 0,
  sendLimitSeq: 8, sendLimitBytes: 131_072 };

describe('read-only terminal dimensions', () => {
  it('retries a blocked notice before its output even if another size is observed meanwhile', async () => {
    const { broker, native, replay, client } = await shared(false);
    const send = client.sendControl.bind(client);
    let blocked = true;
    client.sendControl = (ch, record) => {
      if (record.t === 'x-term-size' && blocked) {
        blocked = false;
        native.rows = 41;
        native.latestSeq = 2;
        replay.chunks.push({ seq: 2, data: 'second' });
        return false;
      }
      return send(ch, record);
    };
    native.rows = 33;
    native.latestSeq = 1;
    replay.chunks.push({ seq: 1, data: 'first' });
    broker.say(credit);
    await until(() => broker.of('term.out').at(-1)?.lastSeq === 2);
    expect(broker.heard.map(e => e.record).filter(r => r.ch === 2).slice(1)
      .map(r => [r.t, r.size?.rows ?? r.firstSeq]))
      .toEqual([['x-term-size', 33], ['term.out', 1], ['x-term-size', 41], ['term.out', 2]]);
    expect(replay.resizes).toBe(0);
  });

  it('orders a change before the next output and uses the existing opened size after a gap', async () => {
    const { broker, native, replay, sid, client } = await shared(false);
    expect(broker.of('term.opened')[0]!.size).toEqual({ cols: 80, rows: 24 });
    expect(broker.of('x-workstation-name')).toEqual([]);
    broker.say(credit);
    await until(() => replay.reads >= 1);
    native.cols = 110;
    native.rows = 40;
    native.latestSeq = 1;
    replay.chunks.push({ seq: 1, data: 'new dimensions' });
    await until(() => broker.of('term.out').length === 1);
    await wait(50);
    expect(broker.of('x-term-size')).toEqual([{ v: 1, t: 'x-term-size', ch: 2, s: expect.any(Number), sid,
      incarnation: 'i1', size: { cols: 110, rows: 40 } }]);
    expect(validateTrunkRecord(broker.of('x-term-size')[0]).ok).toBe(true);
    native.rows = 44;
    native.latestSeq = 5;
    replay.gap = { fromSeq: 2, toSeq: 4 };
    replay.chunks = [{ seq: 5, data: 'recovered' }];
    await until(() => broker.of('term.out').length === 2);
    expect(broker.of('term.opened')[1]!.size).toEqual({ cols: 110, rows: 44 });
    expect(broker.heard.filter(({ record }) => record.ch === 2).map(({ record }) => record.t))
      .toEqual(['term.opened', 'x-term-size', 'term.out', 'term.gap', 'term.opened', 'term.out']);
    for (const { record, body } of broker.heard) expect(body).toEqual(Buffer.from(trunkRecordJcsBytes(record as never)));
    expect(replay.resizes).toBe(0);
    expect(client.getState()).toBe('ready');
  });

  it('finishes the previous segmented output across a credit pause before changing size', async () => {
    const { broker, native, replay } = await shared(false);
    native.latestSeq = 1;
    replay.chunks.push({ seq: 1, data: 'x'.repeat(17_000) });
    broker.say({ ...credit, sendLimitSeq: 1 });
    await until(() => broker.of('term.out').length === 1);
    expect(broker.of('term.out')[0]!.segLast).toBe(false);
    native.rows = 31;
    native.latestSeq = 2;
    replay.chunks.push({ seq: 2, data: 'after' });
    broker.say(credit);
    await until(() => broker.of('term.out').at(-1)?.lastSeq === 2);
    const events = broker.heard.map(e => e.record).filter(e => e.ch === 2);
    expect(events.slice(-3).map(e => e.t)).toEqual(['term.out', 'x-term-size', 'term.out']);
    expect(events.at(-3)).toMatchObject({ lastSeq: 1, segLast: true });
    expect(events.at(-2)!.size).toEqual({ cols: 80, rows: 31 });
    expect(events.at(-1)!.firstSeq).toBe(2);
  });
});
