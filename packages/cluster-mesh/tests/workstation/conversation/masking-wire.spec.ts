import { expect, it, vi } from 'vitest';
import * as rules from '../../../src/shared/secret-values.js';
import { createHash } from 'node:crypto';
import type { SxData } from '../../../src/trunk/sx.js';
import { trunkRecordJcsBytes } from '../../../src/trunk/wire.js';
import { projectJoinedCatalogueRow } from '../../../src/workstation/link/catalogue.js';
import { shared, until } from './broker.js';
import { answer, toolUse, toolResult, turnEnd, user } from './fixtures.js';

const kinds = {
  status: true, content_delta: true, tool_call_start: true, tool_call_delta: true,
  tool_call_result: true, done: true, error: true,
} satisfies Record<keyof SxData, true>;
const fingerprint = (text: string) => createHash('sha256').update(text).digest('hex');

it('screens the public link adapter before its own presence limits', () => {
  const label = 'u:' + 'meadow'.repeat(32) + '@host.invalid';
  const row = projectJoinedCatalogueRow({ sessionId: 'demo', hostKind: 'native', operable: true, excluded: false,
    state: 'running', presenceFresh: true, presence: { name: label, workspace: { label },
      heartbeatAt: new Date().toISOString(), sessionId: 'main', state: 'running' } });
  expect(row.name === 'u:[masked]@host.invalid' && row.workspaceLabel === row.name).toBe(true);
});

it('screens session and workspace names before fitting a catalogue update or its next snapshot', async () => {
  const { broker, client, presences } = await shared(true);
  const marker = 'orchid-moon';
  presences.push({ instance: 'desk', sessionId: 'main', state: 'running', heartbeatAt: new Date().toISOString(),
    name: 'u:' + marker.repeat(7) + '@host.invalid', workspace: { label: 'token=' + marker },
    launchContext: { nativePty: { session: 'demo' } } });
  const updated = () => broker.of('cat.delta').flatMap(r => r.upserts).find(row => row.name);
  await until(() => !!updated());
  expect(broker.heard.some(({ body }) => Buffer.from(body).includes(marker))).toBe(false);
  expect(updated().name === 'u:[masked]@host.invalid').toBe(true);
  expect(updated().workspaceLabel === 'token=[masked]').toBe(true);
  broker.say({ t: 'watch.stop', ch: 1 });
  broker.say({ t: 'watch.start', ch: 1 });
  await until(() => broker.of('cat.snapshot.end').length === 2);
  expect(broker.of('cat.snapshot.part').at(-1)?.rows[0].name === updated().name).toBe(true);
  expect(client.getState()).toBe('ready');
});

it('can send hidden and the next turn even when the screen fails at the wire', async () => {
  const { broker, watch, claude, client } = await shared(true);
  watch();
  const events = () => broker.of('sx.event');
  await until(() => events().length === 4);
  const failure = vi.spyOn(rules, 'maskValues').mockImplementation(() => { throw new Error('failed'); });
  try {
    claude.append(user('b', 'password: violet'));
    await until(() => events().length === 5);
    expect(events()[4]!.payload.data.metadata.text === '[hidden]').toBe(true);
  } finally { failure.mockRestore(); }
  claude.append(answer('c', 'next'), turnEnd('e'));
  await until(() => events().length === 7);
  expect(events()[5]!.payload.data.delta).toBe('next');
  expect(client.getState()).toBe('ready');
});

it('covers every event kind at the encoder and keeps masked and raw excerpts out of diagnostics', async () => {
  const marker = 'orchid-moon';
  const { broker, claude, watch, onAudit, client, sid } = await shared(true, 'token=' + marker);
  const input = { a: 'v'.repeat(6990), data: [{ password: marker }] };
  claude.append(user('u2', 'pwd: ' + marker), toolUse('t', 'call', input), toolResult('r', 'call', 'secret=' + marker),
    answer('a', 'token=' + marker, null, { isApiErrorMessage: true }), turnEnd('end'));
  watch();
  const frames = () => broker.heard.filter(h => h.record.t === 'sx.event');
  await until(() => frames().length === 8);
  const bytes = frames().reduce((n, { body }) => n + body.length, 0);
  broker.say({ t: 'x-sx-watch', ch: 2, sid, producer: null, afterCliSeq: 0, receivedThroughSeq: 8,
    receivedThroughBytes: bytes, sendLimitSeq: 16, sendLimitBytes: bytes + 131072 });
  await until(() => frames().at(-1)?.record.kind === 'done' && broker.of('x-sx-summary').length > 0);
  expect(new Set(frames().map(h => h.record.kind))).toEqual(new Set(Object.keys(kinds)));
  expect(broker.heard.some(({ body }) => Buffer.from(body).includes(marker))).toBe(false);
  expect(broker.of('x-sx-summary').at(-1)?.name === 'token=[masked]').toBe(true);
  expect(frames().every(({ body }) => body.length <= 8192)).toBe(true);
  const diagnostics = JSON.stringify([onAudit.mock.calls, client.readLinkStatus()]);
  expect([marker, '[masked]', '[hidden]'].some(value => diagnostics.includes(value))).toBe(false);
});

it('returns the same masked answer and hash through history with no change to live credit', async () => {
  const { broker, claude, sid, watch, client, revision } = await shared(true);
  const raw = 'q '.repeat(3495) + 'user:pink-moon@host.invalid ' + '🌻'.repeat(800);
  const expected = raw.replace('pink-moon', '[masked]');
  claude.append(user('u2', 'go'), answer('a', raw), turnEnd('e'));
  watch();
  const events = () => broker.of('sx.event');
  await until(() => events().length === 8);
  const live = events().filter(r => r.kind === 'content_delta' && r.payload.turnId === 'u2')
    .map(r => r.payload.data.delta).join('');
  expect(fingerprint(live)).toBe(fingerprint(expected));
  broker.say({ t: 'term.close', ch: 2, sid });
  claude.append(...Array.from({ length: 20 }, (_, i) => user('new' + i, 'go')));
  broker.say({ t: 'term.open', ch: 3, sid, mode: 'observe', afterSeq: null, receivedSegBytes: 0, shareRevision: revision });
  await until(() => broker.of('term.opened').length === 2);
  broker.say({ t: 'x-sx-watch', ch: 3, sid, producer: null, afterCliSeq: 0, receivedThroughSeq: 0,
    receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131072 });
  await until(() => events().length === 16);
  const producer = events().at(-1)!.producer;
  broker.say({ t: 'x-sx-history', ch: 3, sid, producer, requestId: 'older', before: null });
  const pages = () => broker.of('x-sx-page');
  await until(() => pages().at(-1)?.last === true);
  expect(pages().every((page, i) => page.index === i && page.producer === producer)).toBe(true);
  const old = pages().filter(r => r.event?.kind === 'content_delta' && r.event.turnId === 'u2')
    .map(r => r.event.data.delta).join('');
  expect(fingerprint(old)).toBe(fingerprint(live));
  expect(events()).toHaveLength(16);
  expect(client.getState()).toBe('ready');
  expect(broker.heard.every(({ record, body }) => Buffer.from(trunkRecordJcsBytes(record as never)).equals(Buffer.from(body)))).toBe(true);
});
