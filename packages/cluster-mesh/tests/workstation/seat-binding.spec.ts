import { chmodSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runWorkstationCli } from '../../src/workstation/cli.js';
import { runAccounts } from '../../src/workstation/seat-usage/command.js';
import { fileRefresh } from '../../src/workstation/seat-usage/binding.js';
import { readStore } from '../../src/workstation/seat-usage/store.js';
import { day, hour, minute, type Report } from '../../src/workstation/seat-usage/model.js';
import { readAccounts } from '../../src/workstation/seat-usage/read.js';
import { parseUsage, sample } from '../../src/workstation/seat-usage/reports.js';

const uid = process.getuid?.() ?? -1;
let home: string, stateDir: string, now: number, used: number, reset: number, output: string[];
let probe: () => Report | Promise<Report>;
const read = () => readAccounts(stateDir, uid, now, 'cli')!;
const week = (row: number) => read().accounts[row].pools[0].windows.find((window) => window.period === '7d')!;
const command = (...args: string[]) => runAccounts(args, {
  env: { HOME: home, XDG_STATE_HOME: home, LANG: 'fr_CA.UTF-8' }, uid, now: () => now,
  out: (line) => output.push(line), err: (line) => output.push(line),
  collect: async () => probe(),
});
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'seat-binding-'));
  stateDir = join(home, 'sentropic', 'mesh');
  now = Date.parse('2026-12-31T17:00:00Z');
  reset = now + day;
  used = 80;
  output = [];
  probe = () => ({ cells: [sample('all', '7d', used, ++now, reset, 'usage')!] });
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe('account attribution', () => {
  it('opens account help from the workstation CLI without loading MCP', async () => {
    expect(await runWorkstationCli(['accounts', '--help'], {
      env: { HOME: home, XDG_STATE_HOME: home }, uid, out: (line) => output.push(line),
    })).toBe(0);
    expect(output[0]).toContain('cluster-mesh accounts [--json]');
  });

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
    const held = readStore(stateDir, uid);
    expect(fileRefresh(held, 'claude', held.active.claude!.revision, {
      issue: 'unavailable', unavailable: { reason: 'timeout' },
    }, now, now)).toBe(true);
    expect(held.seats[0].unavailable).toBeUndefined();
    expect(held.seats[0].unreadableSince).toBeUndefined();
    expect(week(0).last?.usedPct).toBe(80);
    expect(output.join('\n')).toContain('cluster-mesh accounts use claude "account 1"');
    expect(output.join('\n')).toContain('utilisé');
    await command('use', 'claude', 'account 1');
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
    expect(current.seats[0]).toMatchObject({ issue: null, cells: [{ reading: { usedPct: 80 } }] });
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
    expect(output.at(-1)).toBe('Fichier de suivi des comptes invalide.');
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
    await command('use', 'vibe', 'account 1');
    for (const value of ['50', '20', '10']) {
      expect(await command('record', 'vibe', 'account 1', 'month', value, new Date(++now).toISOString())).toBe(0);
    }
    expect(await command('refresh')).toBe(0);
    expect(read().accounts[0].pools[0].windows[0].last?.usedPct).toBe(10);
    now += hour;
    expect(await command('refresh')).toBe(3);
    expect(read().accounts[0].pools[0].windows[0]).toMatchObject({ status: 'stale', last: { usedPct: 10 } });
  });

  it('records an agy pool and displays one decimal without inventing other window readings', async () => {
    await command('add', 'agy', 'account 1');
    expect(await command('record', 'agy', 'account 1', 'claude-gpt/5h', '0.0999999999999943', new Date(now).toISOString())).toBe(0);
    expect(await command()).toBe(0);
    expect(output).toHaveLength(1);
    expect(output[0]).toContain('0,1 % utilisé');
    const pools = read().accounts[0].pools;
    expect(pools[0].windows.every((window) => window.last === null)).toBe(true);
    expect(pools[1].windows[0].last?.usedPct).toBe(0.1);
  });

  it('guards yearless resets and dismisses the held reading when declaring another Claude seat', async () => {
    await command('add', 'claude', 'account 1');
    await command('add', 'claude', 'account 2');
    await command('use', 'claude', 'account 1');
    const usage = 'Current week (all models):';
    probe = () => ({ cells: parseUsage('claude', `${usage} ${used}% used · day 1 of 7 · resets Jan 7, 10pm (America/Toronto)`, ++now) });
    used = 92;
    expect(await command('refresh')).toBe(0);
    used = 90.1;
    expect(await command('refresh')).toBe(0);
    used = 88.1;
    output.length = 0;
    expect(await command('refresh')).toBe(3);
    expect(week(0).last).toMatchObject({ usedPct: 90.1, resetHint: 'Jan 7 10:00PM America/Toronto', resetsAt: null });
    expect(output).toContainEqual(expect.stringContaining('claude account 1 (en place)'));
    expect(output.join('\n')).not.toContain('5h');
    used = 12;
    await command('use', 'claude', 'account 2');
    expect(await command('refresh')).toBe(0);
    expect(week(1).last?.usedPct).toBe(12);
    expect(read().accounts[0].reason).toBe('inactive');
    await command('use', 'claude', 'account 1');
    expect(await command('refresh')).toBe(3);
    expect(await command('record', 'claude', 'account 1', '7d', '13', new Date(now - minute).toISOString())).toBe(0);
    expect(week(0).last?.usedPct).toBe(90.1);
    expect(readStore(stateDir, uid).seats[0]).toMatchObject({ issue: null });
    expect(await command('record', 'claude', 'account 1', '7d', '13', new Date(now).toISOString())).toBe(0);
    expect(week(0).last?.usedPct).toBe(13);
  });

  it('accepts a held Codex event when reaffirming its seat without another event', async () => {
    await command('add', 'codex', 'account 1');
    await command('use', 'codex', 'account 1');
    probe = () => ({ cells: [sample('all', '7d', used, ++now, reset, 'rollout')!] });
    expect(await command('refresh')).toBe(0);
    reset += 1000;
    expect(await command('refresh')).toBe(3);
    const heldAt = now;
    expect(readStore(stateDir, uid).seats[0].held?.[0].reading.measured).toBe(heldAt);
    now += minute;
    await command('use', 'codex', 'account 1');
    expect(readStore(stateDir, uid).codexEvent).toBe(heldAt);
    expect(week(0).last?.measuredAt).toBe(new Date(heldAt).toISOString());
    probe = () => ({ idle: true });
    expect(await command('refresh')).toBe(0);
    probe = () => ({ issue: 'unavailable', unavailable: { reason: 'not-understood' } });
    expect(await command('refresh')).toBe(3);
    expect(read().accounts[0].unavailable).toEqual({ reason: 'not-understood' });
    expect(output.at(-1)).toContain('réponse non comprise · semaine');
    expect(output.at(-1)).not.toContain(' · codex');
    expect(await command('record', 'codex', 'account 1', '7d', '7', new Date(now).toISOString())).toBe(0);
    const olderEvent = now;
    now += minute;
    await command('use', 'codex', 'account 1');
    probe = () => ({ cells: [sample('all', '7d', 99, olderEvent, reset, 'rollout')!] });
    expect(await command('refresh')).toBe(3);
    expect(week(0).last?.usedPct).toBe(7);
  });

  it('keeps Muse countdowns approximate despite clock and display rounding across refreshes', async () => {
    await command('add', 'muse', 'account 1');
    await command('use', 'muse', 'account 1');
    probe = () => ({ cells: parseUsage('muse', 'Window: 55% used, resets in 2h 0m\nWeekly: 95% used, resets in 3d', now) });
    expect(await command('refresh')).toBe(0);
    now += minute + 200;
    expect(await command('refresh')).toBe(0);
    expect(output.at(-1)).toMatch(/vers .+ \(\+1 j\)/);
    expect(week(0).last).toMatchObject({ resetsAt: null, resetHint: '3d', resetMarginMs: day });
    now += 3 * day;
    expect(week(0).status).toBe('stale');
    expect(await command('record', 'muse', 'account 1', '7d', '40', new Date(now).toISOString())).toBe(0);
  });

  it('shows the closed-list reason and command in text, json and mcp, with no account name in mcp', async () => {
    await command('add', 'claude', 'private seat');
    await command('use', 'claude', 'private seat');
    const unavailable = { reason: 'timeout', command: 'claude -p /usage --strict-mcp-config' } as const;
    probe = () => ({ issue: 'unavailable', unavailable: { ...unavailable } });
    const observed = new Date(now).toISOString();
    await command('record', 'claude', 'private seat', '7d', '15', observed);
    now += minute;
    expect(await command('refresh')).toBe(3);
    expect(readStore(stateDir, uid).seats[0].unavailable).toEqual({ ...unavailable, at: now });
    now += minute;
    expect(await command('record', 'claude', 'private seat', '7d', '13', new Date(Date.parse(observed) - 1).toISOString())).toBe(0);
    expect(read().accounts[0].unavailable).toEqual(unavailable);
    expect(output.join('\n')).toContain('sans réponse à temps');
    expect(output.join('\n')).toContain('claude -p /usage --strict-mcp-config');
    output.length = 0;
    expect(await command('--json')).toBe(0);
    expect(JSON.parse(output[0]).accounts[0].unavailable).toEqual(unavailable);
    expect(await command('mcp-access', 'on')).toBe(0);
    const mcp = readAccounts(stateDir, uid, now, 'mcp')!;
    expect(mcp.accounts[0].unavailable).toEqual(unavailable);
    expect(mcp.accounts[0].name).toBe('account 1');
    expect(JSON.stringify(mcp)).not.toContain('private seat');
  });

  it('reads a 0.58.0 failure and ignores a newer-format cause left behind by 0.58.0', async () => {
    await command('add', 'claude', 'account 1');
    await command('use', 'claude', 'account 1');
    const file = join(stateDir, 'seat-usage.json');
    const data = readStore(stateDir, uid);
    const row = data.seats[0];
    const writeLegacyFailure = () => {
      row.unreadableSince ??= row.issue === 'unavailable' ? row.checked ?? now : now;
      row.issue = 'unavailable';
      row.checked = row.started = now;
      writeFileSync(file, JSON.stringify(data));
    };
    writeLegacyFailure();
    expect(read().accounts[0].unavailable).toBeNull();
    await command();
    expect(output.at(-1)).not.toContain('réponse non comprise');
    row.unavailable = { reason: 'not-installed', command: 'claude -p /usage --strict-mcp-config', at: now };
    writeFileSync(file, JSON.stringify(data));
    expect(read().accounts[0].unavailable?.reason).toBe('not-installed');
    // The older writer changes the check but leaves unfamiliar fields in place.
    row.issue = null;
    delete row.unreadableSince;
    row.checked = row.started = ++now;
    writeFileSync(file, JSON.stringify(data));
    expect(read().accounts[0].unavailable).toBeNull();
    ++now;
    writeLegacyFailure();
    expect(read().accounts[0].unavailable).toBeNull();
    await command();
    expect(output.at(-1)).not.toContain('non installé');
  });

  it('reports the first unreadable time through retries and refuses to overwrite after a backward clock step', async () => {
    await command('add', 'claude', 'account 1');
    await command('use', 'claude', 'account 1');
    now += minute;
    await command('refresh');
    now -= 5;
    expect(await command('refresh')).toBe(3);
    const first = new Date(now).toISOString();
    expect(read().accounts[0].unavailable).toBeNull();
    expect(week(0).last?.usedPct).toBe(80);
    probe = () => ({ issue: 'unavailable' });
    now += minute;
    expect(await command('refresh')).toBe(3);
    expect(read().accounts[0]).toMatchObject({ unreadableSince: first, state: 'unknown' });
    expect(output.at(-1)).toContain('illisible depuis');
    expect(week(0).status).toBe('last known');
  });

  it('prints each tool as soon as it is read, without any account name', async () => {
    for (const tool of ['claude', 'muse']) {
      await command('add', tool, 'private seat');
      await command('use', tool, 'private seat');
    }
    let release!: () => void;
    const slow = new Promise<void>((resolve) => { release = resolve; });
    const errors: string[] = [], lines: string[] = [];
    const done = runAccounts(['refresh'], {
      env: { HOME: home, XDG_STATE_HOME: home, LANG: 'fr_CA.UTF-8' }, uid, now: () => now,
      out: (line) => lines.push(line), err: (line) => errors.push(line),
      collect: async (tool) => {
        if (tool === 'claude') { await slow; return { issue: 'unavailable' }; }
        return { cells: [sample('all', '7d', used, ++now, reset, 'usage')!] };
      },
    });
    await vi.waitFor(() => expect(errors).toEqual(['lecture en cours : claude, muse', 'muse · à jour · lecture en cours : claude']));
    expect(lines).toEqual([]);
    release();
    expect(await done).toBe(3);
    expect(errors.at(-1)).toBe('claude · pas de mesure à jour');
    expect(errors.join()).not.toContain('private seat');
    expect(lines).toHaveLength(2);
  });

  it('serializes overlapping probes per tool and preserves a success when the next probe fails', async () => {
    await command('add', 'claude', 'account 1');
    await command('use', 'claude', 'account 1');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let started!: () => void;
    const entered = new Promise<void>((resolve) => { started = resolve; });
    let calls = 0;
    probe = async () => {
      if (++calls === 2) return { issue: 'unavailable' };
      started();
      await gate;
      return { cells: [sample('all', '7d', used, ++now, reset, 'usage')!] };
    };
    const first = command('refresh');
    await entered;
    const second = command('refresh');
    await new Promise((resolve) => setImmediate(resolve));
    expect(calls).toBe(1);
    release();
    expect(await Promise.all([first, second])).toEqual([0, 3]);
    expect(week(0).last?.usedPct).toBe(80);
  });
});
