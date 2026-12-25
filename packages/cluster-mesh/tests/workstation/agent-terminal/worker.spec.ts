import { linkSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runCli } from '../../../src/workstation/lane-pilot/cli.js';
import { createLanePilot } from '../../../src/workstation/lane-pilot/index.js';
import * as engines from '../../../src/workstation/agent-terminal/engines/index.js';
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
  expect((await f.run()).state).toBe('failed');
  expect(f.fetch).toHaveBeenCalledTimes(1);
  expect(f.pane()).toContain('turnsPerHour');
});

it.each([{ maxTokens: 1 }, { maxTurns: 1 }])('bounds each job by %o', async limits => {
  f.fetch.mockResolvedValueOnce(f.response(undefined, [read]));
  expect((await f.run(limits)).state).toBe('failed');
  expect(f.fetch).toHaveBeenCalledTimes(limits.maxTokens ? 0 : 1);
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

it('checks a native engine and refuses escapes, extra tools, secrets, hard links and non-read Git', async () => {
  const outside = join(f.folder, '../outside');
  writeFileSync(outside, 'private');
  symlinkSync(outside, join(f.folder, 'link'));
  linkSync(outside, join(f.folder, 'second'));
  writeFileSync(join(f.folder, '.env'), 'private');
  f.settings({});
  vi.spyOn(engines, 'engineFor').mockReturnValue(async turn => {
    expect(turn.scheduled).toBe(true);
    turn.receipt.observed = turn.model.id;
    Object.assign(turn.receipt.usage, { input: 9, output: 2 });
    for (const path of ['../outside', 'link', '.env', 'second', '/etc/passwd'])
      expect((await turn.invoke('read', { path }, turn.signal)).status).toBe('error');
    expect((await turn.invoke('git', { form: 'push' }, turn.signal)).status).toBe('error');
    await expect(turn.invoke('run', {}, turn.signal)).rejects.toThrow();
    return 'verified';
  });
  const model = 'claude-fixture';
  expect(await f.run({ model })).toMatchObject({ state: 'done', tokens: 11, effectiveModel: model });
  expect(f.fetch).not.toHaveBeenCalled();
});
