import { appendFileSync, chmodSync, lutimesSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { collect } from '../../src/workstation/seat-usage/collect.js';
import { collectCodex } from '../../src/workstation/seat-usage/codex.js';

const uid = process.getuid?.() ?? -1;
const observed = Date.parse('2026-12-31T17:00:00Z');
let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'seat-collector-')); });
afterEach(() => rmSync(home, { recursive: true, force: true }));

it('allows only the required environment and gives every Claude invocation a fresh empty directory', async () => {
  const bin = join(home, 'bin');
  const state = join(home, 'mesh');
  const parent = join(state, 'seat-usage-claude');
  mkdirSync(bin);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const stale = join(parent, 'attempt-a1b2c3');
  mkdirSync(stale);
  writeFileSync(join(stale, 'artifact'), '');
  const outside = join(home, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'keep'), '');
  symlinkSync(outside, join(parent, 'attempt-d4e5f6'));
  symlinkSync(process.execPath, join(bin, 'node'));
  const common = `#!/usr/bin/env node
if (process.env.HOME !== ${JSON.stringify(home)} ||
    process.env.PATH !== ${JSON.stringify(`${bin}:/usr/bin:/bin`)} ||
    process.env.XDG_RUNTIME_DIR !== ${JSON.stringify(home)} ||
    process.env.DBUS_SESSION_BUS_ADDRESS !== 'unix:path=/tmp/fake-bus' ||
    process.env.LANG !== 'fr_CA.UTF-8' || process.env.LC_MESSAGES !== 'en_CA.UTF-8' ||
    Object.keys(process.env).sort().join(' ') !==
      'DBUS_SESSION_BUS_ADDRESS DISABLE_AUTOUPDATER HOME LANG LC_MESSAGES MUSE_NO_AUTO_UPDATE NO_COLOR PATH XDG_RUNTIME_DIR' ||
    require('node:fs').readFileSync(0).length) process.exit(1);
`;
  const env = { HOME: home, PATH: `${bin}:/usr/bin:/bin`, XDG_RUNTIME_DIR: home,
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/fake-bus', LANG: 'fr_CA.UTF-8', LC_MESSAGES: 'en_CA.UTF-8',
    API_KEY: 'fake', AUTH_TOKEN: 'fake', LC_SECRET: 'fake', DB_PASSWORD: 'fake', GITHUB_TOKEN: 'fake', EXTRA_SETTING: 'fake' };
  const install = (name: string, script: string) => {
    const file = join(bin, name);
    writeFileSync(file, common + script);
    chmodSync(file, 0o775);
  };
  install('claude', `
    const fs = require('node:fs');
    if (require('node:path').dirname(process.cwd()) !== ${JSON.stringify(parent)} || fs.readdirSync('.').length) process.exit(1);
    fs.writeFileSync('artifact', '');
    const args = process.argv.slice(2).join(' ');
    if (args === '--help') console.log('Options:\\n  --no-session-persistence');
    else if (args === '-p /usage --strict-mcp-config --no-session-persistence')
      console.log('Current week (all models): 65% used · resets Jan 4 at 1:30pm');
    else process.exit(1);
  `);
  install('muse', `
    if (process.argv.slice(2).join(' ') !== 'usage') process.exit(1);
    console.log('Window: 0% used, resets in 0m\\nWeekly: 9% used, resets in 1d');
  `);
  const binding = { alias: 1, revision: 1, since: observed - 1 };
  for (const tool of ['claude', 'muse', 'claude'] as const) {
    const result = await collect(tool, binding, 0, home, uid, () => observed, env, state);
    expect(result).toMatchObject({ cells: expect.arrayContaining([
      expect.objectContaining({ period: '7d', reading: expect.objectContaining({ usedPct: tool === 'claude' ? 65 : 9 }) }),
    ]) });
    expect(readdirSync(parent)).toEqual(['attempt-d4e5f6']);
    expect(readdirSync(outside)).toEqual(['keep']);
  }
  install('muse', 'process.exit(1);');
  expect(await collect('muse', binding, 0, home, uid, () => observed, env, state)).toEqual({
    issue: 'unavailable', unavailable: { reason: 'failed', command: 'muse usage' },
  });
});

it('reads the newest Codex journal in a 200-file tree and detects a newer unknown form', () => {
  const codex = join(home, '.codex');
  const folder = join(codex, 'sessions', '2026', '12', '31');
  mkdirSync(folder, { recursive: true });
  chmodSync(codex, 0o775);
  chmodSync(folder, 0o775);
  const old = new Date(observed - 60_000);
  for (let index = 0; index < 197; index++) {
    const path = join(folder, `rollout-old-${index}.jsonl`);
    writeFileSync(path, 'old journal\n');
    utimesSync(path, old, old);
  }
  const unsafeOld = join(folder, 'rollout-old-unsafe.jsonl');
  writeFileSync(unsafeOld, 'old journal\n');
  chmodSync(unsafeOld, 0o666);
  utimesSync(unsafeOld, old, old);
  const link = join(folder, 'rollout-link.jsonl');
  symlinkSync(join(home, 'missing'), link);
  lutimesSync(link, new Date(observed + 1000), new Date(observed + 1000));
  const write = (name: string, type: string, modified: number) => {
    const path = join(folder, name);
    writeFileSync(path, JSON.stringify({ type: 'event_msg', timestamp: new Date(modified).toISOString(),
      payload: { type, rate_limits: { limit_id: 'codex', primary: {
        used_percent: 42, window_minutes: 10080, resets_at: (observed + 86_400_000) / 1000,
      }, secondary: null } } }) + '\n');
    utimesSync(path, new Date(modified), new Date(modified));
  };
  const read = (cursor = 0) => collectCodex(home, uid, () => observed + 2000, observed - 1000, cursor);
  write('rollout-current.jsonl', 'token_count', observed);
  expect(read()).toMatchObject({ cells: [{ reading: { usedPct: 42, measured: observed } }] });
  expect(read(observed)).toEqual({ idle: true });
  write('rollout-new.jsonl', 'changed_form', observed + 1000);
  const codexGone = { issue: 'unavailable', unavailable: { reason: 'not-understood' } };
  expect(read()).toEqual(codexGone);
  expect(read(observed)).toEqual(codexGone);
  const newer = join(folder, 'rollout-new.jsonl');
  for (const content of [
    JSON.stringify({ payload: { accountLimitV2: {} } }) + '\n',
    JSON.stringify({ padding: 'x'.repeat(4 * 1024 * 1024) }) + '\n',
  ]) {
    writeFileSync(newer, content);
    utimesSync(newer, new Date(observed + 1000), new Date(observed + 1000));
    expect(read(observed)).toEqual(codexGone);
  }
  rmSync(newer);
  const current = join(folder, 'rollout-current.jsonl');
  const changed = new Date(observed + 1000);
  appendFileSync(current, JSON.stringify({ type: 'event_msg', timestamp: changed.toISOString(),
    payload: { type: 'token_count', usage_limits: {} } }) + '\n');
  utimesSync(current, new Date(observed), new Date(observed));
  expect(read(observed)).toEqual(codexGone);
  chmodSync(folder, 0o777);
  expect(read()).toEqual(codexGone);
});

it('names not-installed when the tool binary is absent', async () => {
  const bin = join(home, 'bin');
  mkdirSync(bin);
  const binding = { alias: 1, revision: 1, since: observed - 1 };
  expect(await collect('agy', binding, 0, home, uid, () => observed, { HOME: home, PATH: bin }, home)).toEqual({
    issue: 'unavailable', unavailable: { reason: 'not-installed', command: 'agy usage' },
  });
  for (const mode of [0o644, 0o777]) {
    const file = join(bin, 'agy');
    writeFileSync(file, '#!/bin/sh\nexit 0\n');
    chmodSync(file, mode);
    expect(await collect('agy', binding, 0, home, uid, () => observed, { HOME: home, PATH: bin }, home)).toEqual({
      issue: 'unavailable', unavailable: { reason: 'failed', command: 'agy usage' },
    });
  }
});

it('keeps the last Codex reading as the newest journal records a live turn', () => {
  const folder = join(home, '.codex', 'sessions', '2026', '12', '31');
  mkdirSync(folder, { recursive: true });
  const good = join(folder, 'rollout-good.jsonl');
  const line = (at: number, payload: unknown) => `${JSON.stringify({
    type: 'event_msg', timestamp: new Date(at).toISOString(), payload,
  })}\n`;
  const tokenCount = (at: number) => line(at, { type: 'token_count', rate_limits: {
    limit_id: 'codex', primary: { used_percent: 36, window_minutes: 10080,
      resets_at: (observed + 86_400_000) / 1000 }, secondary: null } });
  writeFileSync(good, tokenCount(observed));
  utimesSync(good, new Date(observed), new Date(observed));
  const fresh = join(folder, 'rollout-fresh.jsonl');
  writeFileSync(fresh, line(observed + 1000, { type: 'user_message', message: { content: [] } }));
  utimesSync(fresh, new Date(observed + 1000), new Date(observed + 1000));
  expect(collectCodex(home, uid, () => observed + 2000, observed - 1000, 0)).toMatchObject({
    cells: [{ reading: { usedPct: 36, measured: observed } }],
  });
  const read = () => collectCodex(home, uid, () => observed + 3000, observed - 1000, 0);
  for (const row of [
    { type: 'response_item', payload: { type: 'message', role: 'assistant' } },
    { type: 'event_msg', payload: { type: 'agent_message' } },
    { type: 'token_usage_record', payload: { token_usage: {} } },
    { type: 'response_item', payload: { type: 'function_call_output' },
      metadata: { fallback_token_limit_override: 100 } },
  ]) {
    appendFileSync(fresh, JSON.stringify(row) + '\n');
    utimesSync(fresh, new Date(observed + 1000), new Date(observed + 1000));
    expect(read()).toMatchObject({ cells: [{ reading: { usedPct: 36, measured: observed } }] });
  }
  appendFileSync(fresh, '{"payload":');
  utimesSync(fresh, new Date(observed + 1000), new Date(observed + 1000));
  expect(read()).toMatchObject({ cells: [{ reading: { usedPct: 36, measured: observed } }] });
  appendFileSync(fresh, 'null}\n' + tokenCount(observed + 1000));
  appendFileSync(fresh, line(observed + 1500, { type: 'task_complete' }));
  utimesSync(fresh, new Date(observed + 1500), new Date(observed + 1500));
  expect(read()).toMatchObject({ cells: [{ reading: { usedPct: 36, measured: observed + 1000 } }] });
  appendFileSync(good, line(observed + 2000, { type: 'token_count', usage_limits: {} }));
  utimesSync(good, new Date(observed + 2000), new Date(observed + 2000));
  expect(collectCodex(home, uid, () => observed + 3000, observed - 1000, 0)).toEqual({
    issue: 'unavailable', unavailable: { reason: 'not-understood' },
  });
});

describe('a second Codex read one minute after a good one', () => {
  const at = (offset: number) => new Date(observed + offset);
  const row = (offset: number, payload: unknown) =>
    `${JSON.stringify({ type: 'event_msg', timestamp: at(offset).toISOString(), payload })}\n`;
  const count = (offset: number, used_percent = 36) => row(offset, { type: 'token_count', rate_limits: {
    limit_id: 'codex', primary: { used_percent, window_minutes: 10080, resets_at: (observed + 86_400_000) / 1000 }, secondary: null } });
  const journal = (content: string, offset: number) => {
    const folder = join(home, '.codex', 'sessions', '2026', '12', '31');
    mkdirSync(folder, { recursive: true });
    const path = join(folder, 'rollout-live.jsonl');
    writeFileSync(path, content);
    utimesSync(path, at(offset), at(offset));
  };
  const second = (now = () => observed + 60_000) => collectCodex(home, uid, now, observed - 1000, observed);

  it.each([
    ['a count without limits', row(1000, { type: 'token_count', info: null, rate_limits: null })],
    ['a whole turn without limits', JSON.stringify({ type: 'token_usage_record', payload: {} }) + '\n' +
      row(1000, { type: 'token_count', info: {}, rate_limits: null }) + row(1000, { type: 'task_complete' })],
    ['a tool call with a limit argument', row(1000, { type: 'mcp_tool_call_end', invocation: { arguments: { limit: 50 } } })],
    ['a patch on a file named usage', row(1000, { type: 'patch_apply_end', changes: { '/work/usage.ts': { type: 'update' } } })],
    ['a compacted history longer than the first tail', JSON.stringify({ type: 'compacted', payload: 'x'.repeat(300 * 1024) }) + '\n'],
  ])('keeps the reading after %s', (_name, added) => {
    journal(count(0), 0);
    expect(collectCodex(home, uid, () => observed, observed - 1000, 0)).toMatchObject({ cells: [{ reading: { usedPct: 36 } }] });
    journal(count(0) + added, 1000);
    expect(second()).toEqual({ idle: true });
  });

  it('never takes a count written during the refresh for a count of the future', () => {
    journal(count(0), 0);
    // A running Codex writes as soon as the clock has been looked at.
    expect(second(() => { journal(count(0) + count(1000, 37), 1000); return observed + 500; })).toEqual({ idle: true });
    expect(second()).toMatchObject({ cells: [{ reading: { usedPct: 37, measured: observed + 1000 } }] });
  });

  it('checks the timestamp of a count without limits before accepting it', () => {
    const bare = (offset: number, timestamp?: string) => `${JSON.stringify({
      type: 'event_msg', ...(timestamp === undefined ? {} : { timestamp }), payload: { type: 'token_count', rate_limits: null },
    })}\n`;
    const unavailable = { issue: 'unavailable', unavailable: { reason: 'not-understood' } };
    for (const added of [
      bare(1000),
      bare(1000, 'not-a-date'),
      bare(1000, new Date(observed + 120_000).toISOString()),
    ]) {
      journal(count(0), 0);
      journal(count(0) + added, 1000);
      expect(second()).toEqual(unavailable);
    }
    journal(count(0) + bare(1000, new Date(observed + 1000).toISOString()), 1000);
    expect(second()).toEqual({ idle: true });
  });
});
