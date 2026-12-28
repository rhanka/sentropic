import { existsSync, lstatSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { trunkRecordJcsBytes, type SxPermission } from '../../../src/trunk/index.js';
import { details } from '../../../src/workstation/conversation/approval.js';
import { createLeaseDeadlineClock } from '../../../src/workstation/local/h2a/runtime/remote-agent/lease-deadline.js';
import { controls, identity as controlSession, settle } from '../fixtures/control-link.js';
import { shared, until } from './broker.js';
import { agreementWritten, answer, liveProof, SESSION, user } from './fixtures.js';
import { waiting } from './poll.js';

const examples = JSON.parse(readFileSync(new URL('../../fixtures/ANSWER-EXAMPLES-PHONE-V2.json', import.meta.url), 'utf8'));
const { cards, answers } = examples;
const remainingMs = 58_750;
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
  return content;
}

async function showing(key = 'bash', changes = {}, answersOff = false) {
  const t = await waiting(8, true, undefined, answersOff);
  t.channel.withLease = async (_record, publish) => { publish(remainingMs); return true; };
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
  for (const key of ['bash', 'bashThatWidens', 'edit', 'write', 'webFetch', 'question', 'twoQuestions', 'severalChoices']) {
    const expected = expectedCard(key);
    // The shared example carries the actual space and override alongside a typed escape.
    expected.target = expected.target.replaceAll('\u00a0', '\\u00a0').replaceAll('\u202e', '\\u202e');
    expect(JSON.parse(expected.target), key).toEqual(request(key).input);
    expect(details(request(key), '/work/project')?.exact, key).toEqual(expected);
    const { sent, last } = await showing(key);
    // showing() runs in /work, one directory above the examples' /work/project.
    const scope = key === 'edit' || key === 'write' ? `project/${expected.scope}` : expected.scope;
    expect(last(), key).toMatchObject({ ...expected, scope });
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

it('shows the sandbox policy on the read-only notice and its page', () => {
  const { record, page, bytes } = cards.fieldOutsideTheList;
  expect(metadata(record).detail).toBe('{"sandbox_policy":"none"} · Liste');
  expect(page.data.data.detail).toBe(metadata(record).detail);
  expect(page.data.data).not.toHaveProperty('approvalId');
  expect(trunkRecordJcsBytes({ ...record, ch: Number.MAX_SAFE_INTEGER, s: Number.MAX_SAFE_INTEGER })).toHaveLength(bytes);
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

it('answers.off leaves notices readable, with neither permission capability nor a usable request ID', async () => {
  for (const { card, record } of answers) {
    const t = await showing(card, {}, true);
    expect(metadata(t.sent[0])).toMatchObject({ completePermissionContext: 'unavailable', permissionResponse: 'unavailable' });
    expect(t.last()).not.toHaveProperty('requestId');
    expect(t.last().toolName).toBe(request(card).tool);
    await t.answer(record);
    expect(t.last().disposition).toBe('refused');
    expect(existsSync(t.path('answer'))).toBe(false);
    expect(t.closed).not.toHaveBeenCalled();
  }
});

it('each refusedByWorkstation gives its receipt, and leaves no file behind', async () => {
  for (const { name, card, record, receipt } of examples.refusedByWorkstation) {
    const t = await showing(card);
    const expected = metadata(receipt.record);
    if (name.includes('cannot be read')) unlinkSync(join(t.dir, SESSION + '.ask'));
    if (name.includes('link lost')) t.channel.withLease = async () => false;
    if (expected.reason === 'already-answered') writeFileSync(t.path('answer'), 'first');
    const before = readdirSync(t.dir);
    await t.answer(record);
    expect(expected.requestId, name).toBe(record.requestId);
    expect(t.last(), name).toEqual(expected);
    expect(readdirSync(t.dir), name).toEqual(before);
  }
});

it.each(examples.questionForms)('publishes $name as one ordered answer file', async ({ card, multiSelect, answers }) => {
  const ask = structuredClone(request(card));
  if (multiSelect) ask.input.questions[0].multiSelect = true;
  const t = await showing(card, { asks: [ask] });
  const { requestId, argsDigest } = t.last();
  expect(requestId).toBe(ask.id);
  t.channel.withLease = async (_, publish) => {
    publish(remainingMs);
    expect(JSON.parse(readFileSync(t.path('answer'), 'utf8'))).toEqual({
      v: 2, id: requestId, digest: argsDigest, decision: 'allow', answers, expiresAtMs: t.at + 60_000,
    });
    renameSync(t.path('answer'), t.path('taken'));
    return true;
  };
  await t.answer({ ...examples.answers[0].record, requestId, argsDigest, answers });
  expect(t.last()).toEqual({ requestId, disposition: 'applied', reason: 'taken' });
});

it('keeps ambiguous or unknown question arguments on the terminal', () => {
  const { input, ...ask } = request('twoQuestions');
  const [first, second] = input.questions;
  for (const questions of [
    [first, { ...second, question: ' ' + first.question + ' ' }],
    [first, { ...second, options: [second.options[0], { ...second.options[0], label: ' ' + second.options[0].label }] }],
    [first, { ...second, options: [{ ...second.options[0], extra: true }] }],
    [first, { ...second, extra: true }],
    [{ ...first, multiSelect: true, options: [{ label: 'A, B', description: '' }, ...first.options] }],
  ]) {
    expect(details({ ...ask, input: { questions } }, '/work')?.exact).toBeUndefined();
  }
});

it.each([
  ['missing question', 'twoQuestions', [{ options: [0] }]],
  ['extra question', 'question', [{ options: [0] }, { options: [0] }]],
  ['duplicate index', 'severalChoices', [{ options: [0, 0] }]],
  ['out-of-range index', 'severalChoices', [{ options: [0, 3] }]],
  ['two single-choice options', 'question', [{ options: [0, 1] }]],
  ['words on a command', 'bash', [{ options: [], words: 'Try this' }]],
  ['options and words together', 'severalChoices', [{ options: [0], words: 'Try this' }]],
  ['empty answer', 'question', [{ options: [] }]],
  ['oversized text', 'question', [{ options: [], words: 'é'.repeat(4096) }]],
] as const)('refuses %s before publication', async (_, card, answers) => {
  const t = await showing(card);
  const { requestId, argsDigest } = t.last();
  const lease = vi.spyOn(t.channel, 'withLease');
  await t.answer({ ...examples.answers[0].record, requestId, argsDigest, answers });
  expect(t.last()).toEqual({ requestId, disposition: 'refused', reason: 'invalid-answer' });
  expect(lease).not.toHaveBeenCalled();
  expect(existsSync(t.path('answer'))).toBe(false);
});

it('retracts the v2 file when a v1-only plugin refuses it', async () => {
  const t = await showing('question');
  const record = answers.find((entry: any) => entry.card === 'question').record;
  const result = t.answer(record);
  await until(() => existsSync(t.path('answer')));
  const file = JSON.parse(readFileSync(t.path('answer'), 'utf8'));
  // The former hook will only rename a valid v1 file.
  if (file.v === 1) renameSync(t.path('answer'), t.path('taken'));
  await result;
  expect(t.last()).toEqual({ requestId: record.requestId, disposition: 'refused', reason: 'not-taken' });
  expect(existsSync(t.path('answer'))).toBe(false);
  expect(existsSync(t.path('taken'))).toBe(false);
});

it('delivers every refusal after credit runs out, even with more than eight queued', async () => {
  const t = await showing();
  const ids = Array.from({ length: 14 }, (_, i) => 'stale-' + i);
  for (const requestId of ids) await t.answer({ ...answers[0].record, requestId });
  expect(t.sent).toHaveLength(8);
  for (const s of [2, 3]) {
    const bytes = t.sent.reduce((sum, record) => sum + Buffer.byteLength(JSON.stringify(record)), 0);
    t.stream.grant({ ...t.watch, s, receivedThroughSeq: t.sent.length, receivedThroughBytes: bytes,
      sendLimitSeq: t.sent.length + 8, sendLimitBytes: bytes + 131072 });
    await t.poll();
  }
  expect(t.sent.slice(3).map(metadata)).toEqual(ids.map(requestId =>
    ({ requestId, disposition: 'refused', reason: 'stale-request' })));
});

it('refuses a repeat but waits for the first handoff before delivering the next request', async () => {
  const t = await showing();
  const next = answers.find((a: any) => a.card === 'edit');
  const second = (suffix: string) => join(t.dir, SESSION + '.' + next.record.requestId + '.' + suffix);
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    const first = t.answer();
    await until(() => existsSync(t.path('answer')));
    await t.answer(answers[1].record);
    expect(t.last()).toMatchObject({ requestId: request('bash').id, reason: 'already-answered' });
    renameSync(t.path('answer'), t.path('taken'));
    t.status({ statusUpdatedAt: t.now() });
    t.put({ pid: t.claude.pid, since: t.now(), at: t.now(), asks: [request('edit')] });
    await t.poll();
    expect(t.last().requestId).toBe(next.record.requestId);
    let finished = false;
    const reply = t.answer(next.record).then(() => { finished = true; });
    await vi.advanceTimersByTimeAsync(50);
    await first;
    await until(() => existsSync(second('answer')) || finished);
    expect(existsSync(second('answer'))).toBe(true);
    renameSync(second('answer'), second('taken'));
    await vi.advanceTimersByTimeAsync(50);
    await reply;
    await t.poll();
    expect(t.sent.slice(-2).map(metadata)).toEqual([answers[0], next].map(a => metadata(a.receipt.record)));
  } finally { vi.useRealTimers(); }
});

it.each(['ask', 'want'])('reports a missing .%s inside the lease as a stale request', async suffix => {
  const t = await showing();
  t.channel.withLease = async (_record, send) => {
    unlinkSync(join(t.dir, SESSION + '.' + suffix));
    send(remainingMs);
    return true;
  };
  await t.answer();
  expect(t.sent.map(metadata)).toContainEqual({ requestId: request('bash').id, disposition: 'refused', reason: 'stale-request' });
  expect(existsSync(t.path('answer'))).toBe(false);
});

it('accepts an unchanged ask refreshed during the session lookup', async () => {
  const t = await showing();
  const lookup = t.lookup.getMockImplementation()!;
  t.lookup.mockImplementationOnce(async (...args) => {
    const session = await lookup(...args);
    const path = join(t.dir, SESSION + '.ask');
    writeFileSync(path + '.part', readFileSync(path), { mode: 0o600 });
    renameSync(path + '.part', path);
    return session;
  });
  t.channel.withLease = async (_record, send) => {
    send(remainingMs);
    renameSync(t.path('answer'), t.path('taken'));
    return true;
  };
  await t.answer();
  expect(t.last()).toEqual(metadata(answers[0].receipt.record));
});

it('a take-back, a share or a stop known before the file: nothing written, learnt after: taken back', async () => {
  for (const after of [false, true]) for (const loss of ['control', 'share', 'stop']) {
    const t = await showing();
    let published = false;
    t.channel.withLease = async (_record, send) => {
      if (!after || published) return false;
      send(remainingMs);
      published = existsSync(t.path('answer'));
      if (loss === 'stop') t.stream.close();
      if (loss === 'share') t.allowed.mockReturnValue(false);
      return true;
    };
    await t.answer();
    expect(published, loss).toBe(after);
    expect(existsSync(t.path('answer'))).toBe(false);
    if (loss === 'control') expect(t.last()).toMatchObject({ disposition: 'refused', reason: 'control-lost' });
  }
});

it('an answer never replaces a file', async () => {
  const t = await showing();
  t.channel.withLease = async (_record, send) => {
    writeFileSync(t.path('answer'), 'first', { flag: 'wx', mode: 0o600 });
    send(remainingMs);
    return true;
  };
  await t.answer();
  expect(t.last()).toMatchObject({ disposition: 'refused', reason: 'already-answered' });
  expect(readFileSync(t.path('answer'), 'utf8')).toBe('first');
});

it.each(['taken', 'unproved'])('never republishes a second choice after cleanup of a %s answer', async proof => {
  const t = await showing();
  const decisions: string[] = [];
  t.channel.withLease = async (_record, send) => {
    send(remainingMs);
    if (existsSync(t.path('answer'))) {
      decisions.push(JSON.parse(readFileSync(t.path('answer'), 'utf8')).decision);
      if (proof === 'taken') renameSync(t.path('answer'), t.path('taken'));
      else unlinkSync(t.path('answer'));
    }
    return true;
  };
  await t.answer();
  expect(t.last()).toMatchObject({ disposition: proof === 'taken' ? 'applied' : 'uncertain', reason: proof });
  await t.answer(answers[1].record);
  expect(t.last()).toEqual({ requestId: request('bash').id, disposition: 'refused', reason: 'already-answered' });
  expect(decisions).toEqual(['allow']);
});

it.each(['before', 'after'])('stops only answers when answers.off appears %s publication', async when => {
  const t = await showing();
  const pause = () => writeFileSync(join(t.dir, 'answers.off'), '');
  let published = false;
  t.channel.withLease = async (_record, send) => {
    if (when === 'before') pause();
    send(remainingMs);
    published = existsSync(t.path('answer'));
    if (when === 'after') pause();
    return true;
  };
  await t.answer();
  expect(published).toBe(when === 'after');
  expect(existsSync(t.path('answer'))).toBe(false);
  expect(t.sent.map(metadata)).toContainEqual(expect.objectContaining({ disposition: 'refused' }));
  expect(t.kinds()).toContain('approval_resolved');
  // The delivery receipt and withdrawal drain together. Only the next
  // source poll can authorize the replacement, read-only notice.
  await t.poll();
  expect(t.last()).toMatchObject({ toolName: 'Bash' });
  expect(t.last()).not.toHaveProperty('requestId');
  expect(t.closed).not.toHaveBeenCalled();
});

it.each(['grant', 'request'])('refuses a %s that expires while validating control', async why => {
  const t = await showing();
  let published = false;
  t.channel.withLease = async (_record, send) => {
    t.now.mockReturnValue(t.at + 3000);
    send(why === 'grant' ? 0 : remainingMs);
    published = existsSync(t.path('answer'));
    return true;
  };
  await t.answer({ ...answers[0].record, grantExpiresAtMs: t.at + (why === 'grant' ? 3000 : 60000) });
  expect(published).toBe(false);
  expect(t.sent.map(metadata)).toContainEqual({ requestId: request('bash').id, disposition: 'refused',
    reason: why === 'grant' ? 'control-lost' : 'stale-request' });
});

it.each([-200, 200])('projects the lease budget with a workstation clock offset of %i ms', async offset => {
  const t = await showing();
  const localNow = t.now();
  const serverNow = localNow - offset;
  const leaseExpiresAtMs = serverNow + 60_000;
  let boot = 10_000;
  const clock = createLeaseDeadlineClock({
    wallNow: t.now, monoNow: () => boot, bootNow: () => boot,
    readyServerTimeMs: serverNow, bootWhenAuthWasSentMs: boot, monoWhenAuthWasSentMs: boot,
    qualifiedClock: { bootTimeMs: boot, utcMs: serverNow - 100, utcErrorBoundMs: 10 },
  });
  const { input, send, frames } = controls({
    async validateRemoteOperation() {
      boot = 10_050;
      t.now.mockReturnValue(localNow + 20);
      return true;
    },
  }, {
    readDeadlineClock: () => clock,
    shareRevision: '1',
    withLiveChatAllowed: (_sid, _revision, enqueue) => { enqueue(); return { allowed: true }; },
  });
  send({ ...controlSession, ch: 2, v: 1, s: 1, t: 'term.ctl', action: 'acquire', shareRevision: '1', leaseExpiresAtMs });
  await settle();
  expect(frames.at(-1)).toMatchObject({ state: 'granted', epoch: 1 });
  let published: unknown;
  t.channel.withLease = async ({ epoch, grantExpiresAtMs, decision }, publish) => {
    if (!epoch || !grantExpiresAtMs) return false;
    return input.withChatLease(2, {
      sid: controlSession.sid, epoch, grantExpiresAtMs, operation: 'sx.permission',
      decision: decision === 'allow' ? 'allow-once' : 'deny',
    }, (_lease, budget) => {
      publish(budget);
      published = JSON.parse(readFileSync(t.path('answer'), 'utf8'));
      renameSync(t.path('answer'), t.path('taken'));
    });
  };
  await t.answer({ ...answers[0].record, epoch: 1, grantExpiresAtMs: serverNow + 150 });
  expect(t.last()).toEqual(metadata(answers[0].receipt.record));
  expect(published).toEqual({
    ...answers[0].file.content, expiresAtMs: localNow + 120,
  });
});

it.each([
  [400, 600, 800, 259],
  [600, 400, 800, 259],
  [600, 800, 400, 259],
])('uses the earliest of the grant (%i), lease (%i) and authority (%i)', (grant, lease, authority, remaining) => {
  const epoch = examples.about.grantExpiresAtMs;
  const clock = createLeaseDeadlineClock({
    bootNow: () => 10_100, monoNow: () => 10_100, wallNow: () => epoch - 200,
    readyServerTimeMs: epoch, bootWhenAuthWasSentMs: 10_000, monoWhenAuthWasSentMs: 10_000,
    qualifiedClock: { bootTimeMs: 10_000, utcMs: epoch, utcErrorBoundMs: 20 },
    authorityDeadlines: { authorityExpiresAtMs: epoch + authority, stateExpiresAtMs: epoch + 1000 },
  });
  expect(clock.remainingMs(epoch + Math.min(grant, lease))).toBe(remaining);
});

it.each([-1, 1.5, Infinity, NaN])('refuses an invalid remaining lease budget of %s', async budget => {
  const t = await showing();
  t.channel.withLease = async (_, publish) => { publish(budget); return true; };
  await t.answer();
  expect(t.last()).toEqual({ requestId: request('bash').id, disposition: 'refused', reason: 'control-lost' });
  expect(existsSync(t.path('answer'))).toBe(false);
});

it('taken, taken back, neither: applied, refused, uncertain', async () => {
  for (const { card, record, file, receipt } of answers) {
    const t = await showing(card);
    t.channel.withLease = async (_record, send) => {
      send(remainingMs);
      expect(lstatSync(t.path('answer')).mode & 0o777).toBe(0o600);
      expect(JSON.parse(readFileSync(t.path('answer'), 'utf8'))).toEqual({
        ...file.content, expiresAtMs: t.at + 60_000,
      });
      renameSync(t.path('answer'), t.path('taken'));
      throw new Error('late failure in the lease');
    };
    await t.answer(record);
    expect(t.last()).toEqual(metadata(receipt.record));
    expect(existsSync(t.path('taken'))).toBe(false);
  }
  const t = await showing();
  t.channel.withLease = async (_record, send) => {
    send(remainingMs);
    unlinkSync(t.path('answer'));
    return true;
  };
  await t.answer();
  expect(t.last()).toEqual(metadata(examples.unconfirmed.workstation.record));
  const timeout = await showing();
  await timeout.answer();
  expect(timeout.last()).toMatchObject({ disposition: 'refused', reason: 'not-taken' });
});

it('requires an unexpired grant and fresh evidence at publication, even after the host accepts the lease', async () => {
  for (const why of ['missing', 'expired', 'swapped', 'ended']) {
    const t = await showing();
    const cmd = { ...answers[0].record };
    if (why === 'missing') delete cmd.grantExpiresAtMs;
    if (why === 'expired') cmd.grantExpiresAtMs = t.at;
    if (why === 'ended') t.status({ status: 'busy' });
    let wrote = false;
    t.channel.withLease = async (_record, send) => {
      if (why === 'swapped') t.put({ pid: t.claude.pid, asks: [request('write')] });
      send(why === 'expired' ? 0 : remainingMs);
      wrote = existsSync(t.path('answer'));
      return true;
    };
    await t.answer(cmd);
    expect(wrote, why).toBe(false);
    expect(t.sent.some(row => metadata(row)?.disposition === 'refused'), why).toBe(true);
  }
});

it('a wrong answer record leaves the link up', async () => {
  const { broker, sid, client, watch } = await shared(true);
  watch();
  await until(() => broker.of('sx.event').length === 4);
  for (const invalid of examples.neverPassTheGrammar) broker.say({ ...invalid, sid });
  broker.say({ ...answers[0].record, sid, ch: 99 });
  broker.say({ ...answers[0].record, sid });
  expect(client.getState()).toBe('ready');
  await until(() => broker.of('sx.event').some(e => metadata(e)?.disposition === 'refused'));
  expect(client.getState()).toBe('ready');
});

it('8,192 bytes leave with an id, 8,193 without, and the other terminal stays connected', async () => {
  const measure = (e: any) => trunkRecordJcsBytes({ ...e, ch: Number.MAX_SAFE_INTEGER, s: Number.MAX_SAFE_INTEGER }).length;
  // Keep each measurement on a first wait with identical envelope lengths.
  // No busy transition or partial rewrite of a previous ask can enter the sample.
  async function send(content: string, id: string) {
    const { broker, claude, sid, revision, client, watch, bridge } = await shared(true);
    broker.say({ t: 'term.open', ch: 3, sid, mode: 'observe', afterSeq: null,
      receivedSegBytes: 0, shareRevision: revision });
    await until(() => broker.of('term.opened').length === 2);
    claude.append(user('u2', 'go', { promptId: 'prompt-1' }));
    const at = Date.now();
    claude.setSession({ status: 'waiting', statusUpdatedAt: at, waitingFor: 'permission prompt' });
    watch();
    const events = () => broker.of('sx.event');
    await until(() => events().length === 5);
    const base = join(claude.env.HOME, '.config', 'sentropic', 'live-text', SESSION);
    await until(() => agreementWritten(base + '.want'));
    writeFileSync(base + '.part', JSON.stringify({ ...cards.write.ask, ...liveProof(claude), session: SESSION, at, since: at,
      asks: [{ ...request('write'), id, input: { file_path: '/work/big.txt', content } }] }), { mode: 0o600 });
    renameSync(base + '.part', base + '.ask');
    await until(() => events().length === 6);
    expect(client.getState()).toBe('ready');
    expect(bridge.activeChannelCount()).toBe(2);
    return events()[5]!;
  }
  const prefix = '🍎"\\\n';
  const first = await send(prefix, request('write').id);
  expect(metadata(first).requestId).toBe(request('write').id);
  const content = prefix + 'x'.repeat(8192 - measure(first));
  const exact = await send(content, largest.requestId);
  expect(metadata(exact).requestId).toBe(largest.requestId);
  expect(measure(exact)).toBe(8192);
  const preview = await send(content + 'x', largest.requestId);
  expect(metadata(preview).target).toBe('big.txt');
  expect(metadata(preview).requestId).toBeUndefined();
});

it('a refreshed file does not extend an expired display', async () => {
  const t = await showing();
  const now = t.last().expiresAt + 1;
  t.now.mockReturnValue(now);
  t.put({ at: now, pid: t.claude.pid, asks: [request('bash')] });
  let wrote = false;
  t.channel.withLease = async (_record, send) => {
    send(remainingMs);
    wrote = existsSync(t.path('answer'));
    if (wrote) renameSync(t.path('answer'), t.path('taken'));
    return true;
  };
  await t.answer({ ...answers[0].record, grantExpiresAtMs: now + 60_000 });
  expect(wrote).toBe(false);
  expect(t.last()).toMatchObject({ disposition: 'refused', reason: 'stale-request' });
});

it('stop retracts a published file before a slow lease call returns', async () => {
  const t = await showing();
  let release!: () => void;
  const stalled = new Promise<void>(resolve => { release = resolve; });
  t.channel.withLease = async (_record, send) => { send(remainingMs); await stalled; return true; };
  const result = t.answer();
  try {
    await until(() => existsSync(t.path('answer')));
    t.stream.close();
    expect(existsSync(t.path('answer'))).toBe(false);
  } finally { release(); await result; }
});

it('retracts at grant expiry even during a stalled control check', async () => {
  const t = await showing();
  const budget = 153;
  const wall = t.now();
  let published!: () => void;
  const publication = new Promise<void>(resolve => { published = resolve; });
  let renewing!: () => void;
  const renewal = new Promise<void>(resolve => { renewing = resolve; });
  let release!: () => void;
  const stalled = new Promise<void>(resolve => { release = resolve; });
  t.channel.withLease = async (_record, send) => {
    if (!existsSync(t.path('answer'))) {
      send(budget);
      published();
    } else {
      renewing();
      await stalled;
    }
    return true;
  };
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] });
  const result = t.answer({ ...answers[0].record, grantExpiresAtMs: wall + budget });
  try {
    await Promise.race([publication, result]);
    expect(existsSync(t.path('answer'))).toBe(true);
    await vi.advanceTimersByTimeAsync(50);
    await Promise.race([renewal, result]);
    t.now.mockReturnValue(wall - 100);
    await vi.advanceTimersByTimeAsync(budget - 51);
    expect(existsSync(t.path('answer'))).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(existsSync(t.path('answer'))).toBe(false);
    await result;
    expect(t.last()).toMatchObject({ disposition: 'refused', reason: 'control-lost' });
  } finally {
    release();
    t.stream.close();
    vi.useRealTimers();
    await result;
  }
});

async function stalled(sent: number) {
  const t = await showing();
  for (let i = t.sent.length; i < sent; i++) await t.answer({ ...answers[0].record, requestId: 'old-' + i });
  expect(t.sent).toHaveLength(sent);
  return t;
}

async function answerAtQueue(t: Awaited<ReturnType<typeof showing>>) {
  let written = false;
  t.channel.withLease = async (_record, publish) => {
    publish(remainingMs);
    written = existsSync(t.path('answer'));
    if (written) renameSync(t.path('answer'), t.path('taken'));
    return true;
  };
  await t.answer();
  return written;
}

it.each([6, 7])('counts queued text before reserving a receipt with %i records sent', async count => {
  const t = await stalled(count);
  t.handoff.mockImplementationOnce(() => { throw new Error('retry handoff'); });
  t.claude.append(answer('a', 'queued', null));
  await t.poll();
  expect(t.handoff.mock.results.at(-1)?.type).toBe('throw');
  expect(t.sent).toHaveLength(count);
  const written = await answerAtQueue(t);
  expect(written).toBe(count === 6);
  if (count === 7) {
    expect(t.sent[7].payload.data).toEqual({ delta: 'queued' });
    const bytes = t.sent.reduce((sum, record) => sum + Buffer.byteLength(JSON.stringify(record)), 0);
    t.stream.grant({ ...t.watch, s: 2, receivedThroughSeq: 8, receivedThroughBytes: bytes,
      sendLimitSeq: 9, sendLimitBytes: bytes + 131072 });
    await t.poll();
    expect(t.last()).toMatchObject({ disposition: 'refused', reason: 'not-taken' });
    return;
  }
  expect(metadata(t.sent[6])).toEqual(metadata(answers[0].receipt.record));
  expect(t.sent[7].payload.data).toEqual({ delta: 'queued' });
  expect(t.sent.map(r => r.cliSeq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  const tail = structuredClone(t.sent.slice(count));
  expect(t.stream.attach(t.channel, { ...t.watch, producer: t.producer, afterCliSeq: count }, true)).toBe(true);
  await t.poll();
  expect(t.sent.slice(8, 10)).toEqual(tail);
  expect(t.sent.slice(8).map(r => r.cliSeq)).toEqual([7, 8, 9]);
});

it('refuses before writing during replay even with spare credit', async () => {
  const t = await stalled(4);
  const replay = structuredClone(t.sent[3]);
  expect(t.stream.attach(t.channel, { ...t.watch, producer: t.producer, afterCliSeq: 3 }, true)).toBe(true);
  expect(await answerAtQueue(t)).toBe(false);
  await t.poll();
  expect(t.sent[4]).toEqual(replay);
  expect(t.last()).toMatchObject({ disposition: 'refused', reason: 'not-taken' });
});

it('refuses before writing when the site has seen seven and the workstation sent eight', async () => {
  const t = await stalled(7);
  const seen = t.sent.slice();
  await t.answer({ ...answers[0].record, requestId: 'crossing' });
  expect(t.sent).toHaveLength(8);
  const reply = t.answer();
  let done = false;
  void reply.then(() => { done = true; });
  await until(() => done || existsSync(t.path('answer')));
  expect(existsSync(t.path('answer'))).toBe(false);
  await reply;
  const bytes = seen.reduce((sum, record) => sum + Buffer.byteLength(JSON.stringify(record)), 0);
  t.stream.grant({ ...t.watch, s: 2, receivedThroughSeq: seen.length, receivedThroughBytes: bytes,
    sendLimitSeq: seen.length + 8, sendLimitBytes: bytes + 131072 });
  await t.poll();
  expect(t.sent).toHaveLength(9);
  expect(t.last()).toMatchObject({ disposition: 'refused', reason: 'not-taken' });
});

it('keeps the last place for the first answer through a duplicate and ordinary output', async () => {
  const t = await stalled(7);
  const reply = t.answer();
  await until(() => existsSync(t.path('answer')));
  await t.answer();
  expect(t.sent).toHaveLength(7);
  renameSync(t.path('answer'), t.path('taken'));
  t.claude.setSession({ status: 'busy' });
  await t.poll();
  await reply;
  await t.poll();
  expect(t.sent).toHaveLength(8);
  expect(t.last()).toMatchObject({ disposition: 'applied', reason: 'taken' });
});

it.each(['expiry', 'answers.off', 'detach', 'close'])('releases receipt credit on %s', async cause => {
  const t = await stalled(6);
  const budget = 500;
  let published!: () => void;
  const publication = new Promise<void>(resolve => { published = resolve; });
  t.channel.withLease = async (_, send) => {
    send(cause === 'expiry' ? budget : remainingMs);
    published();
    return true;
  };
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] });
  const reply = t.answer({ ...answers[0].record, grantExpiresAtMs: t.now() + budget });
  try {
    await Promise.race([publication, reply]);
    expect(existsSync(t.path('answer'))).toBe(true);
    if (cause === 'expiry') await vi.advanceTimersByTimeAsync(budget);
    if (cause === 'answers.off') {
      writeFileSync(join(t.dir, 'answers.off'), '');
      await vi.advanceTimersByTimeAsync(50);
    }
    if (cause === 'detach') t.stream.detach();
    if (cause === 'close') t.stream.close();
    expect(existsSync(t.path('answer'))).toBe(false);
    await reply;
  } finally { vi.useRealTimers(); }
  if (cause === 'close' || cause === 'detach') {
    expect(t.sent).toHaveLength(6);
    const watch = { ...t.watch, sendLimitSeq: 1 };
    expect(t.stream.attach(t.channel, watch, false)).toBe(cause === 'detach');
    await t.poll();
    expect(t.sent).toHaveLength(cause === 'detach' ? 7 : 6);
  } else {
    expect(metadata(t.sent[6])).toMatchObject({ disposition: 'refused',
      reason: cause === 'expiry' ? 'control-lost' : 'not-taken' });
    if (cause === 'expiry') await t.answer({ ...answers[0].record, requestId: 'stale' });
    expect(t.sent).toHaveLength(8);
  }
});
