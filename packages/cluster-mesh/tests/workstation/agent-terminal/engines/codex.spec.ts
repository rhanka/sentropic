import { chmodSync, existsSync, linkSync, mkdirSync, statSync, symlinkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { gpt, installBox, row, state } from './boxed.js';
import { env, folder, home, journal, start, trace } from './support.js';
import { engineFor } from '../../../../src/workstation/agent-terminal/engines/index.js';

it('offers a quoted, human-run device login for a new private home, without touching the regular home', () => {
  env.XDG_STATE_HOME = join(home, "a b'c");
  installBox('', false);
  expect(existsSync(env.XDG_STATE_HOME)).toBe(false);
  const model = row();
  for (const dir of [state(), join(state(), 'tmp')]) {
    const stat = statSync(dir);
    expect(stat.isDirectory()).toBe(true);
    expect(stat.mode & 0o777).toBe(0o700);
  }
  expect(model).toMatchObject({ state: 'login', local: true });
  expect(model.note).toContain('Codex is not signed in for stp. Run env -i /usr/bin/bwrap ');
  expect(model.note).toContain(`--bind '${home}/a b'\\''c/sentropic/stp/codex' /home/stp`);
  expect(model.note).toMatch(/login --device-auth$/);
  expect(model.note).not.toMatch(/never|\.codex/);
  expect(() => engineFor({ ...model, state: 'ready' }, env, folder)).toThrow('not signed in');
  expect(trace()).toEqual([]);
});

it.each(['.', 'sentropic'])('refuses a state parent writable by others (%s) before creating private state', part => {
  env.XDG_STATE_HOME = join(home, 'state');
  installBox('', false);
  const dir = join(env.XDG_STATE_HOME, part);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const mode of [0o775, 0o757]) {
    chmodSync(dir, mode);
    expect(row()).toMatchObject({ state: 'down', note: expect.stringContaining('writable') });
    expect(existsSync(join(dir, part === '.' ? 'sentropic' : 'stp'))).toBe(false);
  }
  chmodSync(dir, 0o755);
  expect(row().state).toBe('login');
});

it.each(['symbolic', 'hard'])('identifies a %s link to the login file without offering sign-in', kind => {
  installBox();
  const file = join(state(), 'auth.json');
  if (kind === 'hard') linkSync(file, join(home, 'second'));
  else {
    unlinkSync(file);
    symlinkSync(join(home, 'missing'), file);
  }
  const model = row();
  expect(model.state).toBe('down');
  expect(model.note).toMatch(/^Codex .*auth\.json.*\.$/);
  expect(model.note).not.toMatch(/0700|--device-auth/);
});

it('refuses linked homes and state under the repository', () => {
  installBox('', false);
  mkdirSync(join(state(), '..'), { recursive: true, mode: 0o700 });
  symlinkSync(home, state());
  expect(row()?.state).toBe('down');
  env.XDG_STATE_HOME = folder;
  expect(row()?.state).toBe('down');
});

it('stays unavailable when bwrap fails or disappears, with no direct execution', () => {
  installBox('denied');
  const model = row();
  expect(model.state).toBe('down');
  expect(model.note).toMatch(/^Codex is unavailable.*bubblewrap.*\.$/);
  unlinkSync(join(home, 'bwrap'));
  expect(row()).toEqual(model);
  expect(() => engineFor(model, env, folder)).toThrow('bubblewrap');
  expect(trace()).toEqual([]);
});

it('starts one clean sandbox per turn, verifies the inventory before asking, and records only totals', async () => {
  installBox();
  const { loop, lines, ensure, run } = await start({ model: row() });
  expect(await loop.turn('text')).toEqual({ status: 'done', text: 'answer from Codex' });
  const [{ argv, env: passed, hostCwd }] = trace();
  expect(passed).toEqual([]);
  expect(hostCwd).toBe('/');
  expect(argv).toEqual(expect.arrayContaining(['--unshare-user', '--unshare-ipc', '--unshare-pid', '--die-with-parent', '--clearenv',
    '--remount-ro', '--new-session', 'app-server', '--stdio', 'shell_tool', 'hooks', 'web_search="disabled"', 'multi_agent_v2', 'memories']));
  expect(argv.filter((arg: string) => arg === '--bind')).toHaveLength(1);
  expect(argv[argv.indexOf('--bind') + 1]).toBe(state());
  expect(argv.join(' ')).not.toMatch(/--unshare-net|never|\.codex|cards|\/run\/user/);
  const sent = trace().filter(frame => frame.method);
  expect(sent.map(entry => entry.method)).toEqual(['initialize', 'initialized', 'getAuthStatus', 'thread/start', 'experimentalFeature/list',
    'mcpServerStatus/list', 'hooks/list', 'plugin/installed', 'turn/start']);
  expect(sent[0].params.capabilities.experimentalApi).toBe(true);
  expect(sent[2].params).toEqual({ includeToken: false, refreshToken: false });
  expect(sent[3].params).toMatchObject({ model: gpt, ephemeral: true, allowProviderModelFallback: false,
    approvalPolicy: 'untrusted', approvalsReviewer: 'user', sandbox: 'read-only', cwd: '/work', environments: [],
    dynamicTools: [{ type: 'function', name: 'stp_read', description: 'read', inputSchema: { type: 'object' } }] });
  expect(trace().filter(frame => frame.error).map(({ id, error }) => [id, error.code])).toEqual([[1, -32601], ['later', -32601]]);
  expect(journal().at(-2)).toMatchObject({ requested: gpt, observed: gpt, ignoredEvents: 2,
    usage: { input: 12, output: 8, cacheRead: 4, cacheWrite: 0, rounds: null, costUsd: null } });
  expect(lines.filter(text => text.startsWith('assistant '))).toEqual(['assistant answer from Codex']);
  expect(JSON.stringify([lines, journal()])).not.toMatch(/private|vendor-id|unreadable/);
  expect(await loop.turn('again')).toMatchObject({ status: 'done' });
  expect(new Set(trace().filter(frame => frame.pid).map(frame => frame.pid)).size).toBe(2);
  expect(run).not.toHaveBeenCalled();
  expect(ensure).not.toHaveBeenCalled();
});

it('reports approval refusal and a bounded result with a durable intent before a granted effect', async () => {
  installBox();
  const { loop, ask, run } = await start({ model: row() }, 'edit');
  ask.mockResolvedValueOnce({ allow: false, network: false, gitWrite: false, space: 'closed' });
  expect(await loop.turn('edit')).toMatchObject({ status: 'done' });
  expect(run).not.toHaveBeenCalled();
  expect(trace().find(entry => entry.result).result.success).toBe(false);
  expect(await loop.turn('edit')).toMatchObject({ status: 'done' });
  expect(run).toHaveBeenCalledOnce();
  expect(trace().filter(entry => entry.result).at(-1)).toEqual({ id: 2, result: {
    success: true, contentItems: [{ type: 'inputText', text: '[masked] ' + 'a'.repeat(91) }] } });
  expect(journal().slice(-7).map(event => event.type)).toEqual(['prompt', 'reply', 'intent', 'outcome', 'reply', 'usage', 'end']);
  expect(JSON.stringify(journal())).not.toMatch(/ghp_|vendor-id/);
});

it.each(['different', 'unsafe', 'enabled', 'early', 'early-hook', 'key', 'mcp'])('withholds the request on %s', async setup => {
  installBox(setup);
  const { loop, run } = await start({ model: row() });
  expect(await loop.turn('withhold')).toMatchObject({ status: 'failed' });
  expect(run).not.toHaveBeenCalled();
  expect(JSON.stringify(trace())).not.toContain('withhold');
});

it.each(['commandExecution', 'fileChange', 'webSearch', 'imageGeneration', 'imageView', 'mcpToolCall', 'collabAgentToolCall',
  'hookPrompt', 'subAgentActivity', 'contextCompaction'].map(type => 'native ' + type).concat(
  ['embedded', 'nested', 'approval', 'foreign', 'namespace', 'unknown', 'repeat', 'rerouted', 'unsafe-policy', 'new-thread',
    'echo', 'crash']))('stops on %s', async scenario => {
  installBox();
  const { loop, ensure, run, lines } = await start({ model: row() });
  const end = await loop.turn(scenario);
  expect(end.status).toBe('failed');
  expect(end.cause).toMatch(/^[^\r\n]+\/model/);
  if (scenario.startsWith('native ') || scenario === 'approval' || scenario === 'nested')
    expect(end.cause).toContain('outside the stp tools');
  if (scenario === 'rerouted') expect(journal().at(-2).observed).toBe('other-model');
  expect(run).toHaveBeenCalledTimes(scenario === 'repeat' ? 1 : 0);
  expect(ensure).not.toHaveBeenCalled();
  expect(JSON.stringify([journal(), lines])).not.toMatch(/private|\[call |Answered by/);
});

it('interrupts the identified turn and reaps the program and a detached child', async () => {
  installBox();
  const { loop } = await start({ model: row() });
  const work = loop.turn('hang');
  await vi.waitFor(() => expect(trace().some(frame => frame.child)).toBe(true));
  loop.stop();
  expect(await work).toMatchObject({ status: 'stopped' });
  expect(trace().at(-1)).toMatchObject({ method: 'turn/interrupt', params: { threadId: 'thread', turnId: 'turn' } });
});

it('revokes an outstanding approval when the program ends the turn early', async () => {
  installBox();
  const { loop, ask, run } = await start({ model: row(), limits: { stopMs: 50 } });
  ask.mockImplementationOnce(() => new Promise(() => {}));
  expect(await loop.turn('pending')).toMatchObject({ status: 'failed', cause: expect.stringContaining('during a tool call') });
  expect(run).not.toHaveBeenCalled();
  expect(journal().at(-3)).toMatchObject({ type: 'outcome', result: { status: 'interrupted' } });
});

it('aborts the active hand before recording the end of an interrupted turn', async () => {
  installBox();
  const { loop, run } = await start({ model: row() });
  run.mockImplementationOnce((_, __, signal) => new Promise(resolve => signal.addEventListener('abort',
    () => resolve({ status: 'interrupted', text: 'cancelled', truncated: false }))));
  const work = loop.turn('stop-hand');
  await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
  loop.stop();
  expect(await work).toMatchObject({ status: 'stopped' });
  expect(journal().at(-3)).toMatchObject({ type: 'outcome', result: { status: 'interrupted' } });
});
