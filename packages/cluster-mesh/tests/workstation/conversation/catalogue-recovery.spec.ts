import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import * as transcript from '../../../src/workstation/conversation/snapshot.js';
import { findClaudeSession } from '../../../src/workstation/conversation/claude-session.js';
import { HISTORY_CONSENT } from '../../../src/workstation/conversation/consent.js';
import { LiveTextFiles } from '../../../src/workstation/conversation/live-files.js';
import { ConversationStream } from '../../../src/workstation/conversation/stream.js';
import { clearShareOptIn, resolveShareAllowlistFilePath, setShareOptIn } from '../../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { transcriptProof } from '../../../src/workstation/local/h2a/runtime/remote-agent/resume-shares.js';
import { shared, until } from './broker.js';
import { answer, fakeClaude, turnEnd, user } from './fixtures.js';
import { host, piece } from './plugin-host.js';
import { wait } from './reader.js';
import { rewriteStatus, rewrites, statusPath } from './status-rewrite.js';

// The catalogue also samples the row for summaries. Race the watch's read.
const inWatchTick = new AsyncLocalStorage<boolean>();
const readingWatch = () => inWatchTick.getStore() === true;

async function pinnedStream() {
  const context = await shared(true, { name: 'previous longer status row', status: 'idle', pinnedAnonymous: true });
  const { catalogue, claude, sid, native, revision, findSession, onClose } = context;
  const stream = new ConversationStream('pinned', sid, { now: Date.now, findSession, onWithdrawn: onClose });
  onTestFinished(() => stream.close());
  const args = [sid, revision, native.generation, native.incarnation] as const;
  const sent = vi.fn<Parameters<ConversationStream['attach']>[0]['send']>(() => 1);
  const handoff = vi.fn(catalogue.conversationHandoff(...args, async () => true, 'claude'));
  expect(stream.attach({
    ch: 2, sid, pid: claude.pid, identity: stream.identity, send: sent,
    allowed: source => catalogue.conversationAllowed(...args, 'claude', source),
    handoff,
  }, { v: 1, t: 'x-sx-watch', s: 1, ch: 2, sid, producer: null, afterCliSeq: 0,
    receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131_072 }, false)).toBe(true);
  await stream.tick();
  expect(sent).toHaveBeenCalled();
  sent.mockClear();
  return { ...context, stream, sent, handoff };
}

it.each(rewrites)('delivers the next event on the same pinned watch after %s', async kind => {
  const { claude, stream, sent, onClose } = await pinnedStream();
  const producer = stream.producer;
  const race = rewriteStatus(claude, kind, readingWatch);
  claude.append(user('u2', 'after the rewrite'));
  await inWatchTick.run(true, () => stream.tick());
  expect(race.mock.calls.filter(([file]) => file.path === statusPath(claude)).length).toBeGreaterThan(1);
  expect(JSON.stringify(sent.mock.calls)).toContain('after the rewrite');
  expect(stream.producer).toBe(producer);
  expect(onClose).not.toHaveBeenCalled();
});

it('delivers a buffered event when the pinned send handoff rereads the replaced status row', async () => {
  const { claude, stream, sent, onClose, handoff } = await pinnedStream();
  const enqueue = handoff.getMockImplementation()!;
  handoff.mockImplementationOnce(async (...args) => {
    const race = rewriteStatus(claude, 'rename', readingWatch);
    try { await enqueue(...args); }
    finally { race.mockRestore(); }
  });
  claude.append(user('u2', 'buffered during the rewrite'));
  await inWatchTick.run(true, () => stream.tick());
  expect(handoff).toHaveBeenCalled();
  expect(JSON.stringify(sent.mock.calls)).toContain('buffered during the rewrite');
  expect(onClose).not.toHaveBeenCalled();
});

it.each(['', '{'])('refuses a pinned watch within one poll when the row stays unreadable (%j)', async contents => {
  const { claude, stream, sent, onClose } = await pinnedStream();
  writeFileSync(statusPath(claude), contents);
  claude.append(user('u2', 'do not send'));
  const start = performance.now();
  await stream.tick();
  expect(performance.now() - start).toBeLessThan(250);
  expect(sent).not.toHaveBeenCalled();
  expect(onClose).toHaveBeenCalledExactlyOnceWith('access-refused');
});

it('refuses a fresh Claude watch on a held terminal when the pinned owner misses a poll', async () => {
  const { broker, catalogue, claude, native, readNativeInventory, revision, sid, watch } =
    await shared(true, { name: 'Synthetic terminal', status: 'idle', pinnedAnonymous: true });
  const allowed = () => catalogue.conversationAllowed(sid, revision, native.generation, native.incarnation);
  expect(await allowed()).toBe(true);
  expect(broker.of('term.opened')).toHaveLength(1);
  readNativeInventory.mockClear().mockResolvedValue({ complete: false, sessions: [] });
  await until(() => readNativeInventory.mock.calls.length >= 2);
  const sessionId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  writeFileSync(join(dirname(claude.path), `${sessionId}.jsonl`),
    user('u2', 'private second transcript', { sessionId }), { mode: 0o600 });
  claude.setSession({ sessionId });
  expect(await findClaudeSession(claude.pid, claude)).toMatchObject({ sessionId });
  expect(catalogue.getProjection()?.rows[0]).toMatchObject({ operable: true, host: 'claude', shareRevision: revision });
  const gate = vi.spyOn(catalogue, 'conversationAllowed');
  watch();
  await until(() => gate.mock.calls.length > 0);
  expect(await gate.mock.results[0]?.value).toBe(false);
  expect(broker.of('sx.event')).toEqual([]);
  expect(broker.of('term.close')).toEqual([]);
});

it.each([true, false])('rejects a different file under the same Claude session and owner (pinned=%s)', async pinnedAnonymous => {
  const { broker, watch, findSession, onClose } =
    await shared(true, { name: 'Synthetic', status: 'idle', pinnedAnonymous });
  const other = fakeClaude([user('other', 'private alternate transcript')]);
  const sample = await findClaudeSession(other.pid, other);
  expect(sample?.transcript).toBeTruthy();
  findSession.mockResolvedValueOnce(sample);
  const reads = vi.spyOn(transcript, 'readPage');
  onTestFinished(() => reads.mockRestore());
  watch();
  await until(() => onClose.mock.calls.length > 0 || broker.of('sx.event').length >= 2);
  expect(findSession).toHaveBeenCalled();
  expect(reads.mock.calls.some(([file]) => file.path === other.path)).toBe(false);
  expect(JSON.stringify(broker.of('sx.event'))).not.toContain('private alternate transcript');
  expect(broker.of('term.close')).toEqual([]);
  watch();
  await until(() => broker.of('sx.event').some(row => row.payload.data.delta === 'answer'));
});

it('streams only the authorized Claude copy before either transcript has an answer', async () => {
  const { broker, watch, claude } = await shared(true, { name: 'Pinned', status: 'busy', pinnedAnonymous: true });
  const question = user('open', 'go', { promptId: 'prompt-1' });
  claude.append(question);
  const other = fakeClaude([question]);
  const root = join(claude.env.HOME, '.config');
  const follow = LiveTextFiles.prototype.follow;
  let reads = 0;
  const spy = vi.spyOn(LiveTextFiles.prototype, 'follow').mockImplementation(function (this: LiveTextFiles, ...args) {
    const reader = follow.apply(this, args);
    return { ...reader, read: async () => { const value = await reader.read(); reads++; return value; } };
  });
  onTestFinished(() => spy.mockRestore());
  watch();
  await until(() => reads > 0);
  const foreign = host(-1, false, root);
  foreign.submit({ transcript_path: other.path });
  await foreign.run([piece('foreign copy ')]);
  expect(foreign.read()).toMatchObject({ transcriptPath: other.path, pid: claude.pid });
  const before = reads;
  await until(() => reads >= before + 2);
  const owner = host(-1, false, root);
  await owner.run([piece('authorized preview ')]);
  await until(() => broker.of('sx.event').some(row => row.payload.data.delta === 'authorized preview '));
  const wire = JSON.stringify(broker.heard.map(item => item.record));
  expect(wire).not.toContain('foreign copy');
  for (const local of [claude.path, other.path, owner.read().grant, owner.read().fileKey]) expect(wire).not.toContain(local);
  expect(readFileSync(claude.path, 'utf8')).not.toContain('authorized preview');
});

it.each([
  ['preview', 'admitted'], ['permission', 'admitted'],
  ['preview', 'first marker read'], ['permission', 'first marker read'],
])('drops a queued Claude %s across paired renewal at %s', async (kind, pause) => {
  const { broker, watch, claude, sid, where, native, revision, catalogue } =
    await shared(true, { name: 'Pinned', status: 'busy', pinnedAnonymous: true });
  const source = (await findClaudeSession(claude.pid, claude))!;
  claude.append(user('open', 'go', { promptId: 'prompt-1' }));
  const plugin = host(-1, false, join(claude.env.HOME, '.config'));
  plugin.setClock(Date.now); // Match the paired reader's lease clock.
  const enterWait = () => claude.setSession({ name: 'Pinned', status: 'waiting', waitingFor: 'permission prompt',
    statusUpdatedAt: Date.now() });
  const digest = () => existsSync(plugin.file('want')) ? readFileSync(plugin.file('want'), 'utf8') : '';
  const admittedMarker = () => digest().endsWith('?') &&
    statSync(plugin.file('lease'), { throwIfNoEntry: false })?.size === 0 &&
    Math.ceil(statSync(plugin.file('want')).mtimeMs) < Date.now();
  watch();
  await until(admittedMarker);
  const oldDigest = digest();
  const oldText = 'queued preview from the original grant ';
  const oldApproval = 'old-grant-file.txt';
  const info = plugin.engine.session.info;
  let entered = false;
  let release!: () => void;
  const lookup = new Promise<void>(resolve => { release = resolve; });
  onTestFinished(() => release());
  if (pause === 'first marker read') {
    const read = plugin.engine.fs.read;
    plugin.engine.fs.read = async path => {
      if (!entered && path === plugin.file('want')) {
        entered = true;
        await lookup;
      }
      return read(path);
    };
  } else if (kind === 'preview') {
    plugin.engine.session.info = async () => {
      entered = true;
      await lookup;
      return info();
    };
  }
  if (kind === 'preview') {
    expect(await plugin.run([piece(oldText), { kind: 'tool', index: 1 }], undefined, 'end')).toEqual([0, 1]);
    expect(entered).toBe(true);
    expect(existsSync(plugin.file('live'))).toBe(false);
  } else {
    expect(plugin.permission({ tool_name: 'Edit', tool_input: { file_path: '/work/' + oldApproval } }))
      .toEqual({ received: [true], unchanged: true });
    await plugin.advance(0);
    if (pause === 'admitted') expect(plugin.calls).toContain('tool_name');
    else {
      expect(entered).toBe(true);
      expect(plugin.calls).not.toContain('tool_name');
    }
    expect(plugin.calls).not.toContain('tool_input');
    expect(existsSync(plugin.file('ask'))).toBe(false);
  }

  broker.say({ t: 'term.close', ch: 2, sid });
  expect(clearShareOptIn(sid, where).ok).toBe(true);
  const renewed = setShareOptIn({ ...where, sid, hostGeneration: native.generation, incarnation: native.incarnation,
    liveChat: true, historyConsent: HISTORY_CONSENT, claudeProof: transcriptProof(source)! });
  if (!renewed.ok) throw new Error(renewed.message);
  const freshRevision = renewed.entry.shareRevision;
  expect(freshRevision).not.toBe(revision);
  await until(() => catalogue.getProjection()?.rows[0]?.shareRevision === freshRevision);
  broker.say({ t: 'term.open', ch: 3, sid, mode: 'observe', afterSeq: null, receivedSegBytes: 0, shareRevision: freshRevision });
  await until(() => broker.of('term.opened').some(row => row.ch === 3));
  const follow = LiveTextFiles.prototype.follow;
  let polls = 0;
  const readerSpy = vi.spyOn(LiveTextFiles.prototype, 'follow').mockImplementation(function (this: LiveTextFiles, ...args) {
    const reader = follow.apply(this, args);
    const read = kind === 'preview' ? 'read' : 'readAsk';
    return { ...reader, [read]: async () => { const value = await reader[read](); polls++; return value; } };
  });
  onTestFinished(() => readerSpy.mockRestore());
  broker.say({ t: 'x-sx-watch', ch: 3, sid, producer: null, afterCliSeq: 0,
    receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131_072 });
  await until(() => admittedMarker() && digest() !== oldDigest);

  if (kind === 'preview') {
    plugin.engine.session.info = info;
  } else {
    enterWait();
    plugin.state();
  }
  release();
  await plugin.advance(0);
  expect.soft(existsSync(plugin.file(kind === 'preview' ? 'live' : 'ask'))).toBe(false);
  expect.soft(plugin.calls).not.toContain(kind === 'preview' ? 'text' : 'tool_input');
  const events = () => broker.of('sx.event').filter(row => row.ch === 3).map(row => row.payload.data);
  const before = polls;
  await until(() => polls >= before + 2);
  expect.soft(JSON.stringify(events())).not.toContain(oldText.trim());
  expect.soft(JSON.stringify(events())).not.toContain(oldApproval);
  expect.soft(events().some(row => row.metadata?.toolName === 'Edit')).toBe(false);
  await until(admittedMarker);
  await plugin.run([piece('fresh preview after renewal ')]);
  await until(() => events().some(row => row.delta === 'fresh preview after renewal '));
  if (kind === 'permission') {
    await until(admittedMarker);
    enterWait();
    plugin.permission();
    plugin.state();
    await plugin.advance(1000); // Run the hook's delayed publish retry on the fake clock.
    await until(() => events().some(row => row.metadata?.toolName === 'Bash' && row.metadata.target === 'ls'));
    expect(plugin.read('ask').grant + '?').toBe(digest());
    expect(JSON.stringify(events())).not.toContain(oldApproval);
  }
});

it('rechecks the source of a buffered history page inside the handoff', async () => {
  const { broker, catalogue, watch, claude, sid, where, findConversation, onClose } =
    await shared(true, { name: 'Pinned', status: 'idle', pinnedAnonymous: true });
  const other = fakeClaude([user('other', 'second selection')]);
  const sample = (await findClaudeSession(other.pid, other))!;
  const file = resolveShareAllowlistFilePath(where);
  const updated = JSON.parse(readFileSync(file, 'utf8'));
  updated.entries[0].claudeProof = transcriptProof(sample);
  expect(updated.entries[0].claudeProof).toMatch(/^[a-f0-9]{64}$/);
  let switchOnSend = false;
  const handoff = catalogue.conversationHandoff;
  vi.spyOn(catalogue, 'conversationHandoff').mockImplementation((...args) => {
    const enqueue = handoff(...args);
    return async (dispatch, source) => {
      if (switchOnSend) {
        // Keep the terminal and revision constant. A fresh independent proof
        // now succeeds for the new file, while the buffered page is from A.
        switchOnSend = false;
        writeFileSync(file, JSON.stringify(updated));
        findConversation.mockResolvedValue(sample);
      }
      return enqueue(dispatch, source);
    };
  });
  for (let i = 0; i < 25; i++) claude.append(user('new' + i, 'recent'), answer('a' + i, 'ok'), turnEnd('e' + i));
  watch();
  await until(() => broker.of('sx.event').length === 8);
  switchOnSend = true;
  broker.say({ t: 'x-sx-history', ch: 2, sid, producer: broker.of('sx.event')[0]!.producer,
    requestId: 'old-page', before: null });
  await until(() => onClose.mock.calls.length > 0 || broker.of('x-sx-page').length > 0);
  expect(switchOnSend).toBe(false);
  expect(broker.of('x-sx-page')).toEqual([]);
  expect(broker.of('term.close')).toEqual([]);
});

it('keeps a transiently selected transcript out of both live and finished summaries', async () => {
  const { broker, claude, findConversation, readNativeInventory } =
    await shared(true, { name: 'Pinned', status: 'idle', pinnedAnonymous: true });
  const summaries = () => broker.of('x-sx-summary');
  await until(() => summaries().at(-1)?.lastLine === 'answer');
  const sessionId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const other = fakeClaude(null);
  other.setSession({ sessionId });
  writeFileSync(join(dirname(other.path), sessionId + '.jsonl'),
    user('other', 'private alternate summary', { sessionId }), { mode: 0o600 });
  const sample = await findClaudeSession(other.pid, other);
  expect(sample?.transcript).toBeTruthy();
  const reads = vi.spyOn(transcript, 'readPage');
  onTestFinished(() => reads.mockRestore());
  // The catalogue gate looks up the owner by pid. Only the sampler sees the other selection.
  findConversation.mockImplementation((...args) => args.length === 2 ? Promise.resolve(sample) :
    findClaudeSession(args[0], claude));
  findConversation.mockClear();
  await until(() => findConversation.mock.calls.filter(args => args.length === 2).length >= 2);
  readNativeInventory.mockResolvedValue({ complete: true, sessions: [] });
  await until(() => summaries().at(-1)?.activity === 'finished');
  expect(reads.mock.calls.some(([file]) => file.path === sample!.transcript!.path)).toBe(false);
  expect(JSON.stringify(summaries())).not.toContain('private alternate summary');
  expect(summaries().at(-1)?.lastLine).toBe('answer');
});

async function watched() {
  const link = await shared(true, 'Session', undefined, 'Studio');
  const { broker, catalogue, contract } = link;
  const summaries = () => broker.of('x-sx-summary');
  await until(() => summaries().length === 1);
  const starts = vi.spyOn(catalogue, 'startWatch');
  broker.say({ t: 'watch.stop', ch: 1 });
  broker.say({ t: 'watch.start', ch: 1 });
  await until(() => summaries().length === 2 && broker.of('cat.snapshot.end').length === 2);
  const [emit] = starts.mock.calls[0]!;
  const original = catalogue.getProjection()!;
  function fail() {
    vi.spyOn(contract, 'planCatalogueSnapshot').mockReturnValueOnce({ partCount: 1000, totalEncodedBytes: 500_000 });
    const tooLarge = { ...original, truncatedRows: 1 };
    emit(tooLarge);
    emit(tooLarge);
    expect(broker.of('err')).toMatchObject([{ ch: 1, code: 'catalogue-too-large' }]);
    expect(starts).toHaveBeenCalledTimes(1);
  }
  return { ...link, summaries, starts, fail, recover: (truncatedRows = 0) => emit({ ...original, truncatedRows }) };
}

it('retries a stable refusal after a minute and reads grants again', async () => {
  const { broker, sid, where, starts, fail, contract } = await watched();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    fail();
    expect(clearShareOptIn(sid, where).ok).toBe(true);
    vi.advanceTimersByTime(59_999);
    expect(starts).toHaveBeenCalledTimes(1);
    vi.mocked(contract.planCatalogueSnapshot).mockImplementationOnce(() => { throw new Error('busy'); });
    vi.advanceTimersByTime(1);
    expect(broker.of('err')).toHaveLength(1);
    expect(starts).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(60_000);
    expect(starts).toHaveBeenCalledTimes(2);
  } finally { vi.useRealTimers(); }
  await until(() => broker.of('cat.snapshot.end').length === 3);
  expect(broker.of('cat.snapshot.end')[2]!.totalRows).toBe(0);
});

it('sends a list made to fit by withdrawal without waiting for the retry minute', async () => {
  const { broker, sid, where, starts, fail, recover } = await watched();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    fail();
    expect(clearShareOptIn(sid, where).ok).toBe(true);
    // The refused list itself is unchanged, but with its only row withdrawn
    // the filtered list is empty and fits, so the watch restarts at once
    // instead of waiting for the retry timer (not advanced here).
    recover(1);
    expect(starts).toHaveBeenCalledTimes(2);
    expect(broker.of('err')).toHaveLength(1);
  } finally { vi.useRealTimers(); }
  await until(() => broker.of('cat.snapshot.end').length === 3);
  expect(broker.of('cat.snapshot.end')[2]!.totalRows).toBe(0);
});

it('reports each changed refusal once and cancels its retry on watch stop', async () => {
  const { broker, fail, recover, contract, starts, onAudit } = await watched();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const schedule = vi.spyOn(globalThis, 'setTimeout');
  const cancel = vi.spyOn(globalThis, 'clearTimeout');
  try {
    fail();
    const plan = vi.mocked(contract.planCatalogueSnapshot).mockReturnValue({ partCount: 1000, totalEncodedBytes: 500_000 });
    vi.advanceTimersByTime(120_000);
    expect(plan).toHaveBeenCalledTimes(3);
    expect(broker.of('err')).toHaveLength(1);
    recover(2);
    recover(2);
    vi.advanceTimersByTime(60_000);
    expect(broker.of('err')).toHaveLength(2);
    expect(onAudit.mock.calls.filter(([event]) => event.kind === 'catalogue-too-large')).toHaveLength(2);
    const retry = schedule.mock.calls.map(([, delay]) => delay).lastIndexOf(60_000);
    expect(retry).toBeGreaterThanOrEqual(0);
    broker.say({ t: 'watch.stop', ch: 1 });
    expect(cancel).toHaveBeenCalledWith(schedule.mock.results[retry]!.value);
    vi.advanceTimersByTime(60_000);
    expect(plan).toHaveBeenCalledTimes(5);
    expect(starts).toHaveBeenCalledTimes(1);
  } finally {
    schedule.mockRestore();
    cancel.mockRestore();
    vi.useRealTimers();
  }
});

it.each([false, true])('restores the whole list and fresh notices once after refusal (withdrawn=%s)', async withdrawn => {
  const { broker, client, sid, where, summaries, starts, fail, recover } = await watched();
  fail();
  if (withdrawn) expect(clearShareOptIn(sid, where).ok).toBe(true);
  recover(withdrawn ? 2 : 0);
  expect(starts).toHaveBeenCalledTimes(2);
  await until(() => broker.of('cat.snapshot.end').length === 3);
  expect(broker.of('cat.snapshot.end')[2]).toMatchObject({ totalRows: withdrawn ? 0 : 1 });
  await until(() => broker.of('x-workstation-name').length === 3 && (withdrawn || summaries().length === 3));
  await wait(80);
  expect(starts).toHaveBeenCalledTimes(2);
  expect(broker.of('cat.snapshot.end')).toHaveLength(3);
  expect(broker.of('x-workstation-name').map(r => r.name)).toEqual(['Studio', 'Studio', 'Studio']);
  expect(summaries().map(r => r.lastLine)).toEqual(Array(withdrawn ? 2 : 3).fill('answer'));
  expect(client.getState()).toBe('ready');
});

it('keeps the history cursor across credit but starts a fresh reader after the site discarded its list', async () => {
  const { broker, sid, claude, watch, client, fail, recover } = await watched();
  for (let i = 1; i < 40; i++) claude.append(user('q' + i, 'hello'), answer('a' + i, 'reply'), turnEnd('e' + i));
  const events = () => broker.of('sx.event');
  watch();
  await until(() => events().length === 8);
  const producer = events()[0]!.producer;
  const older = (requestId: string, before: string | null) =>
    broker.say({ t: 'x-sx-history', ch: 2, sid, producer, requestId, before });
  const pages = () => broker.of('x-sx-page');
  older('one', null);
  await until(() => pages().at(-1)?.last);
  const cursor = pages().at(-1)!.before;
  expect(cursor).toMatch(/^[a-f0-9]{16}$/);
  function grant() {
    const seq = events().length;
    const bytes = broker.heard.filter(f => f.record.t === 'sx.event').reduce((sum, f) => sum + f.body.length, 0);
    broker.say({ t: 'x-sx-watch', ch: 2, sid, producer: null, afterCliSeq: 0, receivedThroughSeq: seq,
      receivedThroughBytes: bytes, sendLimitSeq: seq + 8, sendLimitBytes: bytes + 131_072 });
  }
  grant();
  await until(() => events().length === 16);
  watch(); // A stale zero ACK on a live watch cannot reset either credit or history.
  older('stale', null);
  older('two', cursor);
  await until(() => pages().at(-1)?.requestId === 'two' && pages().at(-1)?.last);
  expect(pages().at(-1)!.before).toBeNull();
  expect(pages().some(r => r.requestId === 'stale')).toBe(false);
  expect(events()).toHaveLength(16);

  grant(); // The old receiver leaves room for a delta, then closes on the catalogue error.
  fail();
  watch();
  recover(2); // A changed list fits even without the unchanged-list fix.
  await until(() => broker.of('cat.snapshot.end').length === 3);
  await wait(30);
  expect(events()).toHaveLength(16);
  watch(); // The new receiver has no checkpoint, so its first frame must be capabilities.
  await until(() => events().length > 16);
  expect(events()[16]).toMatchObject({
    cliSeq: 1, kind: 'status', payload: { data: { status: 'capabilities' } },
  });
  expect(events()[16]!.producer).not.toBe(producer);
  expect(broker.of('term.opened')).toHaveLength(1);
  expect(client.getState()).toBe('ready');
});
