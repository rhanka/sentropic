import { mkdirSync, writeFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { checkLaunch, env, home, id, journal, start, trace } from './support.js';

it('streams once before completion, uses only private stdio, and reports measured and missing usage', async () => {
  const { loop, lines, ensure } = await start();
  const work = loop.turn('stream');
  await vi.waitFor(() => expect(lines).toContain('assistant hello '));
  expect(journal().at(-1).type).toBe('prompt');
  writeFileSync(home + '/continue', '');
  expect(await work).toEqual({ status: 'done', text: 'hello world' });
  expect(lines.filter(line => line.startsWith('assistant'))).toEqual(['assistant hello ', 'assistant world']);
  expect(lines.join(' ')).toContain('Answered by ' + id);
  expect(lines.join(' ')).toMatch(/input 7, output 2, cache read 0, cache write unknown, USD 0.0131, rounds 1/);
  checkLaunch();
  expect(journal().at(-2)).toMatchObject({ type: 'usage', requested: id, observed: id, ignoredEvents: 2,
    usage: { input: 7, output: 2, cacheRead: 0, cacheWrite: null, costUsd: 0.013074200000000001 } });
  expect(JSON.stringify([lines, journal()])).not.toMatch(/credential_expires_at|2099-03-17|ui.render/);
  expect(ensure).not.toHaveBeenCalled();
});

it.each(['one', 'two'])('serializes %s call(s), masks and bounds the reply, assigns fresh ids', async scenario => {
  const { loop, ask, run } = await start();
  expect(await loop.turn(scenario)).toMatchObject({ status: 'done' });
  const count = scenario === 'one' ? 1 : 2;
  expect(ask).toHaveBeenCalledTimes(count);
  expect(run).toHaveBeenCalledTimes(count);
  const outcomes = journal().filter(event => event.type === 'outcome');
  expect(new Set(outcomes.map(event => event.callId)).size).toBe(count);
  expect(trace().filter(event => event.result).map(event => event.result.content[0].text))
    .toEqual(Array(count).fill('[masked] ' + 'a'.repeat(91)));
  expect(JSON.stringify(journal())).not.toMatch(/vendor-id|private notes|private signature|ghp_/);
});

it('requires an approval before an effect and journals the intent first', async () => {
  const { loop, run, ask } = await start({}, 'edit');
  ask.mockResolvedValueOnce({ allow: false, space: 'closed', network: false, gitWrite: false });
  await loop.turn('edit');
  expect(run).not.toHaveBeenCalled();
  expect(trace().at(-1).result.isError).toBe(true);
  await loop.turn('edit');
  expect(run).toHaveBeenCalledOnce();
  expect(journal().map(event => event.type)).toEqual(['open', 'prompt', 'reply', 'outcome', 'reply', 'usage', 'end',
    'prompt', 'reply', 'intent', 'outcome', 'reply', 'usage', 'end']);
  expect(trace().filter(entry => entry.pid)[0].cwd).not.toBe(trace().filter(entry => entry.pid)[1].cwd);
});

it.each(['intruder', 'missing', 'different', 'late-model', 'server', 'hook', 'hook-event', 'plugin', 'key',
  'early-assistant', 'early-stream', 'early-result', 'early-notice', 'no-init', 'empty', 'agent-list', 'agent-string',
  'plugin-path', 'plugin-source', 'plugin-name', 'plugin-extra', 'skill', 'mode', 'permission', 'compact', 'task', 'parent', 'agent-stats',
  'notice-model', 'notice-tool', 'stream-tool', 'error', 'crash', 'before-init', 'early', 'unknown', 'late', 'repeat'])('fails closed on %s without retry', async scenario => {
  const { loop, run, ensure, lines } = await start();
  const end = await loop.turn(scenario);
  expect(end.status).toBe('failed');
  expect(end.cause).toMatch(/^[^\r\n]+$/);
  expect(end.cause).not.toContain('private');
  expect(end.cause).toContain('/model');
  if (scenario === 'before-init') expect(end.cause).toContain('before introducing');
  if (scenario === 'early') expect(end.cause).toContain('outside its verified turn');
  if (scenario === 'no-init' || /^early-(assistant|stream|result)$/.test(scenario)) expect(end.cause).toContain('at startup');
  if (scenario === 'early-notice') expect(end.cause).toContain('tool activity');
  if (scenario === 'empty') expect(end.cause).toContain('without a final answer');
  if (scenario.startsWith('agent-')) {
    expect(end.cause).toContain('another agent');
    expect(lines.join(' ')).toContain('USD 0.0131');
  }
  expect(run).toHaveBeenCalledTimes(scenario === 'repeat' ? 1 : 0);
  expect(trace().filter(entry => entry.pid)).toHaveLength(1);
  expect(ensure).not.toHaveBeenCalled();
  expect(journal().at(-1)).toMatchObject({ type: 'end', status: 'failed' });
  expect(lines.join(' ')).not.toMatch(/Answered by|early text|2099-03-17/);
  if (scenario.includes('model') || scenario === 'different')
    expect(journal().at(-2)).toMatchObject({ requested: id, observed: 'other-model' });
});

it('times out and kills a silent program that ignores TERM', async () => {
  const { loop } = await start({ limits: { callTimeoutMs: 500 } });
  expect(await loop.turn('silence')).toMatchObject({ status: 'failed', cause: expect.stringContaining('timed out') });
  expect(trace()).toHaveLength(1);
});

it('stops the process group and closes the journal during a partial answer', async () => {
  const { loop, lines } = await start();
  const work = loop.turn('stop');
  await vi.waitFor(() => expect(lines).toContain('assistant Still working '));
  loop.stop();
  expect(await work).toMatchObject({ status: 'stopped' });
  expect(journal().at(-1)).toMatchObject({ type: 'end', status: 'stopped' });
});

it('aborts a running hand before closing the turn', async () => {
  const { loop, run } = await start();
  run.mockImplementationOnce((_, __, signal) => new Promise(resolve => signal.addEventListener('abort',
    () => resolve({ status: 'interrupted', text: 'cancelled', truncated: false }))));
  const work = loop.turn('stop-hand');
  await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
  loop.stop();
  expect(await work).toMatchObject({ status: 'stopped' });
  expect(journal().at(-3)).toMatchObject({ type: 'outcome', result: { status: 'interrupted' } });
});

it('masks a secret crossing a partial-message boundary', async () => {
  const { loop, lines } = await start();
  expect(await loop.turn('split')).toMatchObject({ text: 'safe [masked]' });
  expect(JSON.stringify([lines, journal()])).not.toContain('ghp_');
});

it('requires the actual private relay even when the announced inventory looks right', async () => {
  const { loop, run } = await start();
  expect(await loop.turn('no-bridge')).toMatchObject({ status: 'failed', cause: expect.stringMatching(/did not connect.*\/model/) });
  expect(run).not.toHaveBeenCalled();
});

it('revokes a pending approval as soon as a result closes the bridge', async () => {
  const { loop, ask, run } = await start({ limits: { stopMs: 50 } }, 'edit');
  let accept!: () => void;
  ask.mockImplementationOnce(() => new Promise(resolve => { accept = () => resolve({ allow: true, network: false, gitWrite: false, space: 'closed' }); }));
  expect(await loop.turn('end-during-approval')).toMatchObject({ status: 'failed', cause: expect.stringContaining('during a tool call') });
  accept();
  await new Promise(resolve => setImmediate(resolve));
  expect(run).not.toHaveBeenCalled();
  expect(journal().at(-3)).toMatchObject({ type: 'outcome', result: { status: 'interrupted' } });
});

it('sends only the accepted summary and completed calls, dropping unfinished arguments', async () => {
  const { loop, session } = await start();
  await session.append({ type: 'prompt', turn: 'old', text: 'superseded' });
  await session.append({ type: 'reply', model: 'old', content: [{ type: 'text', text: 'old reply' }] });
  await session.append({ type: 'end', status: 'done' });
  await session.append({ type: 'compact', summary: 'approved summary', covered: 2 });
  await session.append({ type: 'prompt', turn: 'paused', text: 'stop' });
  await session.append({ type: 'reply', model: 'old', content: [{ type: 'tool_use', name: 'edit', id: 'opaque', input: { path: 'unapproved' } }] });
  await session.append({ type: 'end', status: 'stopped' });
  await loop.turn('text');
  expect(trace()[0].input).toContain('approved summary');
  expect(trace()[0].input).not.toMatch(/unapproved|opaque|superseded|old reply/);
});

it('counts unknown notices and uses a short private runtime path when the state path is long', async () => {
  env.XDG_STATE_HOME = home + '/' + 'é'.repeat(70);
  env.XDG_RUNTIME_DIR = home + '/run';
  mkdirSync(env.XDG_RUNTIME_DIR, { mode: 0o700 });
  const { loop } = await start();
  expect(await loop.turn('notices')).toMatchObject({ status: 'done' });
  expect(journal().at(-2)).toMatchObject({ ignoredEvents: 3 });
  expect(trace()[0].socket.startsWith(home + '/run/stp-')).toBe(true);
  expect(Buffer.byteLength(trace()[0].socket)).toBeLessThanOrEqual(107);
});

it('withholds a copied tool entry even when streamed in pieces', async () => {
  const { loop, lines } = await start();
  expect(await loop.turn('echo')).toMatchObject({ status: 'failed', cause: expect.stringContaining('copied tool history') });
  expect(lines.filter(line => line.startsWith('assistant '))).toEqual([]);
  expect(journal().some(event => event.type === 'reply')).toBe(false);
});

it('ignores booleans, negative counters and empty strings or lists in nested stats', async () => {
  const { loop } = await start();
  expect(await loop.turn('idle')).toMatchObject({ status: 'done' });
});

it('allows disabled actions and zero usage on another model before and after startup', async () => {
  const { loop } = await start();
  expect(await loop.turn('zero')).toMatchObject({ status: 'done' });
  expect(journal().at(-2)).toMatchObject({ observed: id, ignoredEvents: 2 });
  expect(await loop.turn('other-usage')).toMatchObject({ status: 'failed' });
  expect(journal().at(-2)).toMatchObject({ observed: 'other-model' });
});
