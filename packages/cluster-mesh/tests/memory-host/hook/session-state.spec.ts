import { chmodSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSessionStore } from '../../../src/memory-host/hook/session-state.js';
import { createWorkstation, type Workstation } from './support.js';

let station: Workstation;
beforeEach(() => { station = createWorkstation(); });
afterEach(() => station.remove());
const DAY = 86_400_000;
const START = Date.parse('2026-12-21T12:00:00.000Z');
const store = (days = 0) => createSessionStore(station.stateDir, new Date(START + days * DAY));
const folder = (): string => join(station.stateDir, 'hook-sessions');

describe('session state', () => {
  it('remembers a session in a private file that names neither the CLI nor the session', () => {
    store().write('codex', 'session-1', { folder: station.enrolled });
    const [file, ...rest] = readdirSync(folder());
    expect(rest).toEqual([]);
    expect(file).toMatch(/^[0-9a-f]{64}\.json$/);
    expect(statSync(join(folder(), file!)).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(folder(), file!), 'utf8')).not.toContain('session-1');
    expect(store().read('codex', 'session-1')?.folder).toBe(station.enrolled);
    expect(store().read('muse', 'session-1')).toBeUndefined();
  });

  it('forgets a session at its end, and one that was not seen for 30 days', () => {
    store().write('codex', 'ended', { folder: station.enrolled });
    store().remove('codex', 'ended');
    expect(readdirSync(folder())).toEqual([]);
    store().write('codex', 'old', { folder: station.enrolled });
    expect(store(29).read('codex', 'old')?.folder).toBe(station.enrolled);
    expect(store(31 + 29).read('codex', 'old')).toBeUndefined();
    store(31 + 29).write('codex', 'new', { folder: station.enrolled });
    store(31 + 29).sweep();
    expect(readdirSync(folder())).toHaveLength(1);
  });

  it('keeps a session that stays in use', () => {
    store().write('codex', 'long', { folder: station.enrolled });
    expect(store(20).read('codex', 'long')).toBeDefined();
    expect(store(40).read('codex', 'long')).toBeDefined();
  });

  it('refuses a file that others can read, and a damaged one', () => {
    store().write('codex', 's', { folder: station.enrolled });
    const file = join(folder(), readdirSync(folder())[0]!);
    chmodSync(file, 0o644);
    expect(() => store().read('codex', 's')).toThrow();
    expect(existsSync(file)).toBe(true);
    chmodSync(file, 0o600);
    for (const text of ['{', 'null', '{"folder":3}']) {
      writeFileSync(file, text);
      expect(() => store().read('codex', 's')).toThrow();
    }
  });
});
