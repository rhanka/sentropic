// SPDX-License-Identifier: Apache-2.0
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { KeyRefused, type Models } from '../../../../src/workstation/agent-terminal/models/index.js';
import { userConfigFile } from '../../../../src/workstation/agent-terminal/models/config.js';
import { isTrusted, projectInstructions } from '../../../../src/workstation/agent-terminal/terminal/trust.js';
import type { SessionRow } from '../../../../src/workstation/agent-terminal/types.js';
import { createDesk, row } from './support.js';

let desk: ReturnType<typeof createDesk>;
beforeEach(() => { desk = createDesk(); });
afterEach(() => desk.remove());
const configure = (id: string): void => { const file = userConfigFile({ HOME: desk.base }); mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, JSON.stringify({ defaultModel: id })); };
const saved = (id: string, busy = false): SessionRow => ({ id, folder: desk.folder, title: `about ${id}`, updatedAt: '2026-12-23T10:00:00Z', model: 'mistral-a', turns: 2, busy, conductor: false });

it('imports a key through a hidden prompt and reports available models', async () => {
  desk.typed = ['test-mistral-key'];
  expect(await desk.run('key')).toBe(0);
  expect(desk.prompts).toEqual(['Mistral API key (hidden, Enter to cancel) > ']);
  expect(desk.did).toContain('import Mistral key');
  expect(desk.out).not.toContain('test-mistral-key');
  expect(await desk.run('key', 'accidental-argument')).toBe(2);
  expect(desk.out).not.toContain('accidental-argument');
  expect(await desk.run('models')).toBe(0);
  expect(desk.out).toContain('mistral-a');
});

it('asks once before it lists a folder’s instruction paths', async () => {
  writeFileSync(join(desk.folder, 'CLAUDE.md'), '# Rules\n@rules/MASTER.md\n@../outside.md\n');
  mkdirSync(join(desk.folder, 'rules'));
  writeFileSync(join(desk.folder, 'rules', 'MASTER.md'), 'Use make.');
  writeFileSync(join(desk.base, 'outside.md'), 'SECRET');
  desk.typed = [''];
  await desk.run();
  expect(desk.instructions).toBeUndefined();
  expect(isTrusted(desk.stateDir, desk.folder)).toBe(false);
  expect(desk.out).toContain('Folder not trusted: its instructions and its settings are not used. To trust it, start stp in this folder in your own terminal and answer y.');
  desk.out = '';
  desk.parts = { env: { HOME: desk.base, LANG: 'fr_CA' } };
  desk.typed = [''];
  await desk.run();
  expect(desk.out).toContain('Dossier non approuvé : ses instructions et ses réglages ne sont pas utilisés. Pour l’approuver, lancez stp dans ce dossier dans votre propre terminal et répondez y.');
  desk.parts = {};
  desk.typed = ['y'];
  await desk.run();
  expect(desk.instructions).toEqual(['CLAUDE.md', 'rules/MASTER.md']);
  expect(desk.out).toContain('Trusted project instructions: CLAUDE.md, rules/MASTER.md');
  desk.prompts = [];
  desk.parts = { env: { HOME: desk.base, H2A_NATIVE_PTY_SESSION: 'pane' } };
  await desk.run();
  expect(desk.prompts).toEqual(['> ']);
  expect(desk.instructions).toEqual(['CLAUDE.md', 'rules/MASTER.md']);
});

it('lists only eligible instruction paths inside the repository', () => {
  writeFileSync(join(desk.base, 'outside.md'), 'SECRET');
  symlinkSync(join(desk.base, 'outside.md'), join(desk.folder, 'AGENTS.md'));
  expect(projectInstructions(desk.folder)).toEqual([]);
  writeFileSync(join(desk.folder, 'CLAUDE.md'), 'same');
  symlinkSync('CLAUDE.md', join(desk.folder, 'COPY.md'));
  expect(projectInstructions(desk.folder)).toEqual(['CLAUDE.md']);
});

it('starts with the only usable model without a question, or with the configured one', async () => {
  desk.typed = [''];
  await desk.run();
  expect(desk.out).toContain('work | main | mistral-a | memory on | 1 message | commands: offline bash');
  desk.rows = [row('mistral-a', 'mistral'), row('muse-a', 'muse')];
  configure('muse-a');
  desk.typed = ['', 'hello'];
  await desk.run();
  expect(desk.did).toContain('muse-a <- hello');
});

it('lets the owner choose between several models and keeps the choice when he says so', async () => {
  desk.rows = [row('claude-own', 'anthropic', 'answers'), row('mistral-a', 'mistral')];
  desk.typed = ['', '9', '2', 'y'];
  await desk.run();
  expect(desk.out).toContain('claude-own  (answers only)');
  expect(desk.out).toContain('claude-own answers only: it cannot read files, edit or run commands.');
  expect(JSON.parse(readFileSync(userConfigFile({ HOME: desk.base }), 'utf8'))).toEqual({ defaultModel: 'claude-own' });
});

it('says why the configured model is refused, offers the others, and changes nothing alone', async () => {
  configure('muse-a');
  desk.hidden = [row('muse-a', 'muse', 'down', 'refused by the provider for this program (X)')];
  desk.typed = ['', '1'];
  await desk.run();
  expect(desk.out).toContain('! muse-a: refused by the provider for this program (X)');
  expect(desk.did).toContain('open new-1');
  expect(JSON.parse(readFileSync(userConfigFile({ HOME: desk.base }), 'utf8'))).toEqual({ defaultModel: 'muse-a' });
  desk.did = []; desk.typed = [''];
  // Enter leaves: no other provider is taken.
  desk.typed = ['', ''];
  expect(await desk.run()).toBe(1);
  expect(desk.did).toEqual(['messages closed', 'gateway stopped']);
});

it('offers subscription sign-in first and can start a session with an API key', async () => {
  desk.rows = [];
  desk.typed = ['', 'k', 'test-mistral-key', '1', '', 'hello'];
  expect(await desk.run()).toBe(0);
  expect(desk.did).toContain('import Mistral key');
  expect(desk.did).toContain('mistral-a <- hello');
  expect(desk.out).toMatch(/stp login[^\n]*\n\s+stp key/);
  expect(desk.out).not.toContain('test-mistral-key');
});

it.each(['r', ''])('handles startup inventory failures and a refused replacement key with %j', async retry => {
  let attempts = 0;
  const kept: string[] = [];
  const models: Models = {
    ensure: async () => ({ endpoint: '', token: '' }), stop: async () => {}, find: async () => null,
    async models() {
      if (++attempts === 1) throw new Error('Gateway returned HTTP 503');
      return kept.length ? desk.rows : [row('mistral-a', 'mistral', 'login')];
    },
    removeKey: async () => {},
    async importKey(key) {
      if (key === 'wrong') throw new KeyRefused('Mistral refused the credentials (HTTP 401).');
      kept.push(key);
    },
  };
  desk.parts = { models };
  desk.typed = ['', retry, 'k', 'wrong', 'good', '1', '', 'hello'];
  expect(await desk.run()).toBe(retry ? 0 : 1);
  expect(desk.out).toContain('HTTP 503');
  expect(desk.prompts.filter(prompt => prompt.includes('hidden'))).toHaveLength(retry ? 2 : 0);
  expect(kept).toEqual(retry ? ['good'] : []);
  if (retry) expect(desk.did).toContain('mistral-a <- hello');
});

it('offers the last session, and keeps its model', async () => {
  desk.sessions = [saved('busy', true), saved('s1')];
  desk.lastModel = 'muse-a';
  desk.rows = [row('mistral-a', 'mistral'), row('muse-a', 'muse')];
  configure('mistral-a');
  desk.typed = ['', 'c', 'hello'];
  await desk.run();
  expect(desk.prompts[1]).toContain('about s1');
  expect(desk.did.slice(0, 2)).toEqual(['open s1', 'muse-a <- hello']);
  expect(desk.out).toContain('Bash: interrupted, effects unknown. It is not run again.');
});

it.each([[['-c'], ['']], [['-r', 's1'], ['']], [['-r'], ['', '1']]])('opens a session with %j', async (argv, typed) => {
  desk.sessions = [saved('s1'), saved('s2')];
  desk.typed = typed;
  expect(await desk.run(...argv)).toBe(0);
  expect(desk.did[0]).toBe('open s1');
});

it('answers a script on its output alone, asks nothing, and closes everything', async () => {
  desk.sessions = [saved('s1')];
  expect(await desk.run('-p', 'what is here?')).toBe(0);
  expect(desk.answer).toBe('answer to what is here?\n');
  expect(desk.prompts).toEqual([]);
  expect(desk.did).toEqual(['open new-1', 'mistral-a <- what is here?', 'loop closed', 'close new-1', 'gateway stopped']);
  desk.rows = [row('mistral-a', 'mistral'), row('muse-a', 'muse')];
  expect(await desk.run('-p', 'again')).toBe(1);
  expect(desk.out).toContain('nobody can choose');
});

it('points a disconnected script to stp login without a prompt', async () => {
  desk.rows = [row('mistral-a', 'mistral', 'login')];
  expect(await desk.run('-p', 'hello')).toBe(1);
  expect(desk.out).toBe('! Connect with your Mistral subscription using stp login.\n');
  expect(desk.prompts).toEqual([]);
  expect(desk.answer).toBe('');
});

it('needs a terminal to talk, and refuses what it does not know', async () => {
  desk.parts = { keyboard: null, absent: 'no terminal' };
  expect(await desk.run()).toBe(1);
  expect(desk.out).toContain('no terminal');
  expect(await desk.run('--fast')).toBe(2);
  expect(await desk.run('-p')).toBe(2);
  expect(await desk.run('models')).toBe(0);
  expect(desk.out).toContain('Ready:\n  mistral-a');
});

it('says in one line that it only reads inside another agent, and gives no text to the memory', async () => {
  desk.parts = { absent: 'started inside another agent (CLAUDECODE is set)' };
  desk.typed = ['', 'hello', '/inbox'];
  await desk.run();
  expect(desk.out).toContain('! Offline bash and read-only tools: started inside another agent (CLAUDECODE is set).');
  expect(desk.out).toContain('| memory off | messages off |');
  expect(desk.did).toEqual(['open new-1', 'mistral-a <- hello', 'loop closed', 'close new-1', 'gateway stopped']);
});
