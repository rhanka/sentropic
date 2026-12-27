// SPDX-License-Identifier: Apache-2.0
import { linkSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runCli } from '../../../src/workstation/lane-pilot/cli.js';
import { createLanePilot, reapOrphanedLanes } from '../../../src/workstation/lane-pilot/index.js';
import { fixture } from './worker-fixture.js';

let f: ReturnType<typeof fixture>;
beforeEach(() => { f = fixture(); });
afterEach(() => f.clean());
const read = { type: 'tool_use', name: 'read', id: 'r', input: { path: 'example' } };
async function checkStatus(receipt: Awaited<ReturnType<typeof f.run>>) {
  expect(await f.pilot.readLaneStatus({ laneName: 'job' })).toEqual(receipt);
  const out = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  expect(await runCli(['status', '--name', 'job'])).toBe(0);
  expect(JSON.parse(String(out.mock.calls[0][0]))).toEqual(receipt);
  expect(readFileSync(receipt.resultPath.replace(/\.result\.json$/, '.done'), 'utf8')).toBe(receipt.state + '\n');
}

it('returns a masked answer with the observed model and delegates only reads over private pipes', async () => {
  f.fetch.mockResolvedValueOnce(f.response(undefined, [read])).mockResolvedValueOnce(f.response(undefined,
    [{ type: 'text', text: 'answer\u001b[2J npm_123456789012345678901234567890123456' }]));
  const result = await f.run();
  expect(result).toMatchObject({ jobId: 'job', profile: 'stp', state: 'done', effectiveModel: f.request.model,
    requestedModel: f.request.model, turns: 2, tokens: 28, retrySafe: false, allowDocker: false });
  expect(f.pane()).toMatch(/Tour 2\/3/);
  expect(f.pane()).not.toMatch(/\u001b|npm_1234567890|private brief/);
  const wire = f.fetch.mock.calls.map(call => JSON.parse(String(call[1].body)));
  expect(wire[0].tools.map((t: { name: string }) => t.name).sort()).toEqual(['git', 'list', 'read', 'search']);
  expect(wire[0].messages.at(-1).content).toBe(f.request.harness.prompt);
  expect(JSON.stringify(wire[1])).toContain('a little bird');
  expect(readFileSync(result.logs.stdout, 'utf8')).toMatch(/^answer<U\+001B>/);
  await checkStatus(result);
});

it('binds the job before spawn and never repeats it during work, after completion or on changed input', async () => {
  const first = f.run();
  expect(await f.run()).toMatchObject({ state: 'started', effectiveModel: '' });
  const receipt = await first;
  expect(await f.run()).toEqual(receipt);
  for (const patch of [{ harness: { prompt: 'other' } }, { maxTokens: 1 }, { model: 'other' }, { conductor: 'other' }])
    expect((await f.run(patch)).code).toBe('lane-job-conflict');
  expect(f.launch).toHaveBeenCalledTimes(1);
});

it('shows the conflicting run alongside the original job without changing its receipt', async () => {
  const first = await f.run(), conflict = await f.run({ maxTurns: 2 });
  expect(await f.pilot.readLaneStatus({ laneName: 'job' })).toEqual({ ...first, conflictRunId: conflict.runId });
  expect(JSON.parse(readFileSync(conflict.resultPath, 'utf8')).code).toBe('lane-job-conflict');
  expect(await f.run()).toEqual(first);
});

it.each([{ maxTurns: 31 }, { maxTokens: 600001 }])('rejects %o before binding the name', async limits => {
  expect((await f.run(limits)).code).toBe('lane-job-invalid');
  expect((await f.run({ maxTurns: 30, maxTokens: 600000 })).state).toBe('done');
});

it('allows correction of an unknown model and replays without discovery', async () => {
  f.find.mockResolvedValueOnce({ id: 'other', state: 'down', provider: 'fake', contextWindow: 1, maxOutput: 1 });
  expect((await f.run({ model: 'typo' })).code).toBe('lane-model-not-allowed');
  const first = await f.run();
  expect(first.state).toBe('done');
  f.find.mockClear();
  expect(await f.run()).toEqual(first);
  expect(f.find).not.toHaveBeenCalled();
});

it('refuses a job that still names a local engine model before launch', async () => {
  expect(await f.run({ model: 'claude-sonnet-5' })).toMatchObject({
    state: 'failed', code: 'lane-model-not-allowed',
    reason: 'claude-sonnet-5: choose an exact gateway model with tools from stp models',
  });
  expect(f.launch).not.toHaveBeenCalled();
  expect(f.fetch).not.toHaveBeenCalled();
});

it('keeps a timely answer when shutdown and audit finish past the deadline', async () => {
  f.onClose.mockImplementation(() => vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6000));
  const receipt = await f.run();
  expect(receipt.state).toBe('done');
  expect(receipt.runDurationMs).toBeGreaterThanOrEqual(6000);
  expect(readFileSync(receipt.logs.stdout, 'utf8')).toBe('done\n');
});

it('refuses unverified or nested callers, unsafe features and invalid limits before launch', async () => {
  expect((await createLanePilot().launchHeadlessLane(f.request)).code).toBe('lane-nested-caller-forbidden');
  f.group.mockReturnValueOnce('0::/h2a-agents-lanes.slice/test');
  expect((await f.run({ callerPid: 1 })).code).toBe('lane-nested-caller-forbidden');
  for (const patch of [{ allowDocker: true }, { maxTurns: 0 }, { maxDurationMs: Infinity }, { foreground: false },
    { harness: { prompt: 'x', envFile: '/env' } }, { mirrorDir: f.folder }, { maxTokens: 1.5 }])
    expect((await f.run(patch)).code).toBe('lane-job-invalid');
  expect(await runCli(['run', '--profile', 'stp', '--prompt', 'wrong'])).toBe(2);
  expect(f.launch).not.toHaveBeenCalled();
});

it.each([null, 'different'])('refuses absent or changed gateway evidence %s before using tools', async name => {
  f.fetch.mockResolvedValueOnce(f.response(name, [read, { type: 'text', text: JSON.stringify({ model: f.request.model }) }]));
  const result = await f.run();
  expect(result).toMatchObject({ state: 'failed', code: 'lane-model-mismatch', effectiveModel: name ?? '' });
  expect(f.fetch).toHaveBeenCalledTimes(1);
  await checkStatus(result);
});

it('keeps gateway discovery off without owner approval', async () => {
  f.settings({});
  expect((await f.run()).reason).toContain('loop.allowPaid');
  expect(f.find).not.toHaveBeenCalled();
});

it.each([401, 429])('keeps HTTP %s in the job receipt after a rejected Codex call', async status => {
  f.fetch.mockResolvedValueOnce(Response.json({ error: { message: 'rejected' } }, { status }));
  expect(await f.run()).toMatchObject({
    state: 'failed', code: 'cli-process-failed', reason: expect.stringContaining(`HTTP ${status}`),
  });
  expect(f.fetch).toHaveBeenCalledOnce();
});

it('retains the full reservation when the gateway reports no usage', async () => {
  f.fetch.mockResolvedValueOnce(Response.json({ model: f.request.model, stop_reason: 'end_turn',
    content: [{ type: 'text', text: 'unmeasured' }] }));
  const result = await f.run();
  expect(result).toMatchObject({ state: 'failed', effectiveModel: f.request.model, reason: 'Folder budget · usage' });
  expect(result.tokens).toBeGreaterThan(1024);
  expect(f.pane()).not.toContain('unmeasured');
});

it('charges follow-ups to the shared folder budget and refuses oversized requests before transport', async () => {
  f.settings({ allowPaid: true, turnsPerHour: 1 });
  f.fetch.mockResolvedValueOnce(f.response(undefined, [read]));
  expect(await f.run()).toMatchObject({ state: 'failed', reason: 'Folder budget · turnsPerHour' });
  expect(f.fetch).toHaveBeenCalledTimes(1);
  expect(f.pane()).toContain('turnsPerHour');
});

it.each([{ maxTokens: 1 }, { maxTurns: 1 }])('bounds each job by %o', async limits => {
  f.fetch.mockResolvedValueOnce(f.response(undefined, [read]));
  expect((await f.run(limits)).state).toBe('failed');
  expect(f.fetch).toHaveBeenCalledTimes(limits.maxTokens ? 0 : 1);
});

// Invoke only the pilot's listener, never the test runner's signal handlers.
function requestStop(name: NodeJS.Signals) {
  const before = process.listeners(name);
  return () => process.listeners(name).find(fn => !before.includes(fn))!(name);
}

it.each(['en_US', 'fr_CA'])('reports a requested stop with missing gateway usage in %s', async locale => {
  vi.stubEnv('LC_ALL', locale);
  const stop = requestStop('SIGTERM');
  f.fetch.mockImplementationOnce(async () => { stop(); throw new Error('interrupted'); });
  const receipt = await f.run();
  expect(receipt).toMatchObject({ state: 'stopped', code: 'lane-stopped', reason: 'Stopped by request',
    turns: 1, tokens: expect.any(Number) });
  expect(receipt.tokens).toBeGreaterThan(1024);
  const line = locale === 'fr_CA' ? 'Arrêt à la demande' : 'Stopped by request';
  expect(f.pane()).toContain('[stp · job] ' + line);
  expect(readFileSync(receipt.logs.stderr, 'utf8')).toContain(line);
  expect(f.pane()).not.toMatch(/budget|usage|Job failed|Échec/i);
  expect(reapOrphanedLanes(f.stateDir, { isPidAlive: () => false })).toEqual([]);
  await checkStatus(receipt);
});

it.each(['SIGHUP', 'pipe error'])('distinguishes the cause of an interrupted gateway call on %s', async cause => {
  const stop = requestStop('SIGHUP');
  f.fetch.mockImplementationOnce(async () => {
    if (cause === 'SIGHUP') stop();
    else f.launch.mock.results[0].value.stdin.emit('error', new Error('pipe'));
    throw new Error('interrupted');
  });
  const receipt = await f.run();
  expect(receipt.state).toBe(cause === 'SIGHUP' ? 'stopped' : 'failed');
  expect(receipt.tokens).toBeGreaterThan(1024);
  await checkStatus(receipt);
});

it('records a stop while waiting for a slot without starting the worker', async () => {
  const stop = requestStop('SIGINT');
  f.takeSlot.mockImplementationOnce(() => { stop(); return undefined; });
  const receipt = await f.run();
  expect(receipt).toMatchObject({ state: 'stopped', code: 'lane-stopped' });
  expect(f.launch).not.toHaveBeenCalled();
  await checkStatus(receipt);
});

it('aborts a stalled worker and returns its receipt without retry', async () => {
  f.fetch.mockImplementation((_url, { signal }) => new Promise((_resolve, reject) =>
    signal!.addEventListener('abort', () => reject(new Error('abort')))));
  const result = await f.run({ maxDurationMs: 100 });
  expect(result.state).toBe('stalled');
  await checkStatus(result);
  expect(await f.run({ maxDurationMs: 100 })).toEqual(result);
  expect(f.launch).toHaveBeenCalledTimes(1);
});

it('refuses escapes, extra tools, secrets, hard links and non-read Git requested by a gateway model', async () => {
  const outside = join(f.folder, '../outside');
  writeFileSync(outside, 'private');
  symlinkSync(outside, join(f.folder, 'link'));
  linkSync(outside, join(f.folder, 'second'));
  writeFileSync(join(f.folder, '.env'), 'private');
  const paths = ['../outside', 'link', '.env', 'second', '/etc/passwd'];
  f.fetch.mockResolvedValueOnce(f.response(undefined, [
    ...paths.map((path, index) => ({ ...read, id: 'r' + index, input: { path } })),
    { type: 'tool_use', name: 'git', id: 'g', input: { form: 'push' } },
    { type: 'tool_use', name: 'run', id: 'x', input: {} },
  ]));
  expect(await f.run()).toMatchObject({ state: 'done', tokens: 28, effectiveModel: f.request.model });
  const next = JSON.parse(String(f.fetch.mock.calls[1][1].body));
  expect(next.messages.at(-1).content).toEqual(
    [...paths.map((_, index) => 'r' + index), 'g', 'x'].map(id =>
      expect.objectContaining({ type: 'tool_result', tool_use_id: id, is_error: true })));
});
