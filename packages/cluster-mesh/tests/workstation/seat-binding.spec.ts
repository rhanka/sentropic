import { chmodSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runAccounts } from '../../src/workstation/seat-usage/command.js';
import { fileRefresh } from '../../src/workstation/seat-usage/binding.js';
import { readStore } from '../../src/workstation/seat-usage/store.js';
import { day, hour, minute } from '../../src/workstation/seat-usage/model.js';
import { readAccounts } from '../../src/workstation/seat-usage/read.js';
import { sample } from '../../src/workstation/seat-usage/reports.js';

const uid = process.getuid?.() ?? -1;
let home: string, stateDir: string, now: number, used: number, reset: number, output: string[];
const read = () => readAccounts(stateDir, uid, now, 'cli')!;
const week = (row: number) => read().accounts[row].pools[0].windows.find((window) => window.period === '7d')!;
const command = (...args: string[]) => runAccounts(args, {
  env: { HOME: home, XDG_STATE_HOME: home, LANG: 'fr_CA.UTF-8' }, uid, now: () => now,
  out: (line) => output.push(line), err: (line) => output.push(line),
  collect: async () => ({ cells: [sample('all', '7d', used, ++now, reset, 'usage')!] }),
});
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'seat-binding-'));
  stateDir = join(home, 'sentropic', 'mesh');
  now = Date.parse('2026-12-31T17:00:00Z');
  reset = now + day;
  used = 80;
  output = [];
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe('account attribution', () => {
  it('keeps two Claude histories, refuses a contradiction and accepts a weekly reset', async () => {
    await command('add', 'claude', 'account 1');
    expect(await command('add', 'claude', 'ACCOUNT 1')).toBe(1);
    await command('add', 'claude', 'account 2');
    await command('use', 'claude', 'account 1');
    await command('refresh');
    expect(week(0).status).toBe('fresh');
    now += 16 * minute;
    expect(week(0).status).toBe('fresh');
    await command('use', 'claude', 'account 2');
    used = 12;
    await command('refresh');
    expect(week(0).last?.usedPct).toBe(80);
    expect(week(1).last?.usedPct).toBe(12);
    await command('use', 'claude', 'account 1');
    await command('refresh');
    expect(read().accounts[0].reason).toBe('to-confirm');
    expect(week(0).last?.usedPct).toBe(80);
    expect(output.join('\n')).toContain('cluster-mesh accounts use claude "account 1"');
    expect(output.join('\n')).toContain('utilisé');
    await command('use', 'claude', 'account 1');
    await command('refresh');
    expect(week(0).last?.usedPct).toBe(12);
    now += hour + 1;
    expect(week(0).status).toBe('stale');
    now = reset;
    expect(week(1)).toMatchObject({ status: 'reset', last: { usedPct: 12 } });
    reset += 7 * day;
    used = 2;
    await command('refresh');
    expect(week(0)).toMatchObject({ status: 'fresh', last: { usedPct: 2 } });
  });

  it('rejects a moved reset and a result collected before a later declaration', async () => {
    await command('add', 'muse', 'account 1');
    await command('add', 'muse', 'account 2');
    await command('use', 'muse', 'account 1');
    await command('refresh');
    used = 82;
    reset += hour;
    await command('refresh');
    expect(read().accounts[0].reason).toBe('to-confirm');
    const old = readStore(stateDir, uid).active.muse!;
    await command('use', 'muse', 'account 2');
    const current = readStore(stateDir, uid);
    const cells = [sample('all', '7d', used, ++now, reset, 'usage')!];
    expect(fileRefresh(current, 'muse', old.revision, { cells }, now, now)).toBe(false);
    expect(current.seats[1].cells).toEqual([]);
  });

  it('rejects unsafe files and preserves corruption', async () => {
    await command('add', 'muse', 'account 1');
    await command('add', 'muse', 'account 2');
    const file = join(stateDir, 'seat-usage.json');
    chmodSync(file, 0o644);
    expect(await command('--json')).toBe(1);
    chmodSync(file, 0o600);
    writeFileSync(file, 'invalid');
    expect(await command('forget', 'muse', 'account 1')).toBe(1);
    expect(readFileSync(file, 'utf8')).toBe('invalid');
    rmSync(file);
    symlinkSync(join(home, 'missing'), file);
    expect(await command('--json')).toBe(1);
  });

  it('records an explicit Vibe value or denial without mixing accounts', async () => {
    await command('add', 'vibe', 'account 1');
    await command('add', 'vibe', 'account 2');
    const observed = new Date(now).toISOString();
    await command('record', 'vibe', 'account 1', 'month', '0', observed);
    await command('record', 'vibe', 'account 2', 'denied', observed);
    expect(read().accounts[0].pools[0].windows[0].last?.usedPct).toBe(0);
    expect(read().accounts[1]).toMatchObject({ reason: 'billing-denied', pools: [{ windows: [{ last: null }] }] });
    expect(await command('record', 'vibe', 'account 2', 'month', '12', new Date(now + 1).toISOString())).toBe(1);
  });
});
