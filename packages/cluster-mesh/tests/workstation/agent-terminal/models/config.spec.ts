// SPDX-License-Identifier: Apache-2.0
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { chooseStart, configuredModel, gatewayIdleMs, keepModel, repositoryConfigFile, userConfigFile } from '../../../../src/workstation/agent-terminal/models/config.js';
import type { ModelRow } from '../../../../src/workstation/agent-terminal/types.js';

let folder: string, root: string, env: { HOME: string };
const write = (file: string, text: string): void => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); };
beforeEach(() => { folder = mkdtempSync(join(tmpdir(), 'stp-config-')); root = join(folder, 'work'); env = { HOME: folder }; });
afterEach(() => rmSync(folder, { recursive: true, force: true }));

it('closes an idle gateway after 5 minutes, or as the owner says', () => {
  expect(gatewayIdleMs(env)).toBe(300_000);
  for (const [value, expected] of [['12', 720_000], ['0', 0], ['-1', 300_000], ['"2"', 300_000]] as const) {
    write(userConfigFile(env), `{"gatewayIdleMinutes":${value}}`);
    expect(gatewayIdleMs(env)).toBe(expected);
  }
});

it('reads the file of the owner, then the repository only when it is trusted', () => {
  expect(configuredModel({ env, root, trusted: true })).toEqual({ id: null, source: null, notices: [] });
  write(userConfigFile(env), '{"defaultModel":"one"}');
  write(repositoryConfigFile(root), '{"defaultModel":"two"}');
  expect(configuredModel({ env, root, trusted: false })).toEqual({ id: 'one', source: 'user', notices: [] });
  expect(configuredModel({ env, root, trusted: true })).toMatchObject({ id: 'two', source: 'repository', notices: [expect.stringContaining('two')] });
});

it('takes no address, key, account or permission from a repository', () => {
  write(repositoryConfigFile(root), '{"defaultModel":"two","endpoint":"http://elsewhere","apiKey":"k","account":"a","allow":["*"]}');
  const { id, notices } = configuredModel({ env, root, trusted: true });
  expect(id).toBe('two');
  expect(notices.join()).toMatch(/Ignored: endpoint, apiKey, account, allow/);
  expect(notices.join()).not.toContain('elsewhere');
});

it('refuses a link, a broken file and a strange name', () => {
  write(join(folder, 'other.json'), '{"defaultModel":"two"}');
  mkdirSync(join(root, '.stp'), { recursive: true });
  symlinkSync(join(folder, 'other.json'), repositoryConfigFile(root));
  write(userConfigFile(env), '{"defaultModel":"a\\u001b[2J"}');
  const { id, notices } = configuredModel({ env, root, trusted: true });
  expect(id).toBeNull();
  expect(notices).toHaveLength(1);
});

it('keeps a choice without losing the other values, and never writes over a broken file', () => {
  write(userConfigFile(env), '{"other":1,"defaultModel":"one"}');
  expect(keepModel(env, 'two')).toBeNull();
  expect(JSON.parse(readFileSync(userConfigFile(env), 'utf8'))).toEqual({ other: 1, defaultModel: 'two' });
  expect(statSync(userConfigFile(env)).mode & 0o777).toBe(0o600);
  write(userConfigFile(env), '{broken');
  expect(keepModel(env, 'two')).toContain('Not a readable');
  expect(readFileSync(userConfigFile(env), 'utf8')).toBe('{broken');
});

const row = (id: string, state: ModelRow['state'] = 'ready', note?: string): ModelRow => ({ id, provider: 'p', state, contextWindow: 1, maxOutput: null, ...(note ? { note } : {}) });
it('starts with the configured model, or the only one, or asks', () => {
  const a = row('a'), b = row('b', 'answers'), refused = row('c', 'down', 'why');
  expect(chooseStart('a', a, [a, b])).toEqual({ kind: 'use', row: a });
  expect(chooseStart(null, null, [a, refused])).toEqual({ kind: 'use', row: a });
  expect(chooseStart(null, null, [a, b])).toEqual({ kind: 'ask', rows: [a, b], refused: null });
  expect(chooseStart(null, null, [refused])).toEqual({ kind: 'enrol', refused: null });
  // The only other model is of another choice than the one of the owner: it is asked.
  expect(chooseStart('c', refused, [a, refused])).toEqual({ kind: 'ask', rows: [a], refused: { id: 'c', why: 'why' } });
  expect(chooseStart('z', null, [])).toEqual({ kind: 'enrol', refused: { id: 'z', why: 'unknown model' } });
});
