import { existsSync, lstatSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { trunkRecordJcsBytes, type SxPermission } from '../../../src/trunk/index.js';
import { details } from '../../../src/workstation/conversation/approval.js';
import { shared, until } from './broker.js';
import { SESSION, user } from './fixtures.js';
import { waiting } from './poll.js';

const enabled = vi.hoisted(() => ({ value: true }));
vi.mock('../../../src/workstation/conversation/approval.js', async original => ({
  ...await original<typeof import('../../../src/workstation/conversation/approval.js')>(),
  get SEND_ANSWERS() { return enabled.value; },
}));

const examples = JSON.parse(readFileSync(new URL('../../fixtures/ANSWER-EXAMPLES.json', import.meta.url), 'utf8'));
const { cards, answers } = examples;
const metadata = (record: any) => record.payload.data.metadata;
const request = (key: string) => cards[key].ask.asks[0];
const largest = metadata(cards.largest.record);
function writeRequest(extra: string) {
  const input = JSON.parse(largest.target);
  input.content += extra;
  return { ...request('write'), input, id: largest.requestId };
}

function expectedCard(key: string) {
  const { displayId, toolCallId, expiresAt, ...content } = metadata(cards[key].record);
  expect(displayId).toBe(toolCallId);
  expect(Number.isSafeInteger(expiresAt)).toBe(true);
  // The example omits a field that widens the grant. Keep it visible on the read-only card.
  if (key === 'fieldOutsideTheList') content.detail = '{"sandbox_policy":"none"} · Liste';
  return content;
}

async function showing(key = 'bash', changes = {}) {
  const t = await waiting();
  t.channel.withLease = async (_record, publish) => { publish(); return true; };
  const example = cards[key].ask;
  const asks = key === 'tooLarge' ? [writeRequest('x')] : example.asks;
  t.put({ pid: t.claude.pid + Number(key === 'otherProcess'), asks, ...changes });
  await t.poll(3);
  t.now.mockReturnValue(t.at + 1250);
  await t.poll();
  const command = (record: SxPermission) => ({ ...record, sid: t.channel.sid, ch: t.channel.ch,
    ...(record.grantExpiresAtMs === examples.about.grantExpiresAtMs ? { grantExpiresAtMs: t.at + 60_000 } : {}) });
  const answer = (record = answers[0].record) => t.stream.answer(command(record));
  const path = (suffix: string) => t.path(asks[0].id + '.' + suffix);
  return { ...t, answer, path };
}

it('offers exactly the complete requests in the examples, including invisible characters', async () => {
  for (const key of ['bash', 'bashThatWidens', 'edit', 'write', 'webFetch', 'question']) {
    expect(details(request(key), '/work/project')?.exact, key).toEqual(expectedCard(key));
    const { sent, last } = await showing(key);
    const { argsDigest, requestId, toolName, target, detail } = metadata(cards[key].record);
    expect(last(), key).toMatchObject({ argsDigest, requestId, toolName, target, detail });
    expect(metadata(sent[0])).toMatchObject({ completePermissionContext: 'installed-qualified',
      permissionResponse: 'installed-qualified', literalInput: 'unavailable' });
  }
  for (const [extra, bytes] of [['', 8192], ['x', 8193]] as const) {
    const exact = details(writeRequest(extra), '/work/project')?.exact;
    if (!extra) expect(exact).toEqual(expectedCard('largest'));
    const record = structuredClone(cards.largest.record);
    Object.assign(metadata(record), exact);
    record.ch = record.s = Number.MAX_SAFE_INTEGER;
    expect(trunkRecordJcsBytes(record).length).toBe(bytes);
  }
});

it('no id for each noAnswerBecause', async () => {
  for (const key of Object.keys(cards).filter(key => cards[key].noAnswerBecause)) {
    const { last, kinds } = await showing(key);
    expect(kinds(), key).toEqual(['approval_required']);
    expect(last(), key).not.toHaveProperty('requestId');
    const expected = expectedCard(key);
    const ask = key === 'tooLarge' ? writeRequest('x') : request(key);
    const notice = expected.toolName === 'unknown' ? last() : details(ask, '/work/project')?.content;
    expect(notice, key).toMatchObject(expected);
    expect(last(), key).toMatchObject({ toolName: expected.toolName, argsDigest: expected.argsDigest });
  }
});

it('the file of another process with the same session name is ignored', async () => {
  const { last, sent } = await showing('otherProcess');
  expect(last()).toMatchObject({ toolName: 'unknown', target: 'terminal' });
  expect(JSON.stringify(sent)).not.toContain('Liste');
  const t = await showing();
  t.put({ pid: t.claude.pid + 1, asks: [request('bash')] });
  await t.answer();
  expect(t.last()).toMatchObject({ reason: 'stale-request' });
});

it('withdraws a changed id during one wait, even when the arguments match', async () => {
  const t = await showing();
  expect(t.last().requestId).toBe(request('bash').id);
  t.put({ pid: t.claude.pid, asks: [{ ...request('bash'), id: request('edit').id }] });
  await t.poll(3);
  expect(t.kinds()).toContain('approval_resolved');
  expect(t.last()).not.toHaveProperty('requestId');
});

it('constant off: no id, no bit, all refused', async () => {
  const actual = await vi.importActual<typeof import('../../../src/workstation/conversation/approval.js')>(
    '../../../src/workstation/conversation/approval.js');
  expect(actual.SEND_ANSWERS).toBe(false);
  enabled.value = false;
  try {
    for (const { card, record } of answers) {
      const t = await showing(card);
      expect(metadata(t.sent[0])).toMatchObject({ completePermissionContext: 'unavailable', permissionResponse: 'unavailable' });
      expect(t.last()).not.toHaveProperty('requestId');
      expect(t.last().toolName).toBe(request(card).tool);
      await t.answer(record);
      expect(t.last().disposition).toBe('refused');
      expect(existsSync(t.path('answer'))).toBe(false);
    }
  } finally { enabled.value = true; }
});
