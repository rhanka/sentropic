import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, openSync, readFileSync } from 'node:fs';
import { uptime } from 'node:os';
import { join } from 'node:path';
import { syncDirectory, writeComplete } from '../../shared/durable.js';
import { withLock } from '../../shared/locks.js';
import { readBootId } from '../../shared/succession-lock.js';
import { ownerValues } from '../models/config.js';

export type Limit = 'turnsPerHour' | 'turnsPerDay' | 'tokensPerHour' | 'tokensPerDay' | 'paid' | 'usage' | 'overrun' | 'storage';
type Charge = { id: string; boot: string; time: number; turns: number; tokens: number };
const hour = 3600, day = 24 * hour;
const count = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0;

export function loopLimits(env: NodeJS.ProcessEnv) {
  const own = ownerValues(env).loop as Record<string, unknown> | undefined;
  const take = (name: string, fallback: number) => {
    const n = own?.[name];
    return n === undefined ? fallback : count(n) ? n : 0;
  };
  const turnsPerHour = take('turnsPerHour', 30), tokensPerHour = take('tokensPerHour', 600_000);
  return { turnsPerHour, tokensPerHour, turnsPerDay: take('turnsPerDay', 10 * turnsPerHour),
    tokensPerDay: take('tokensPerDay', 10 * tokensPerHour), allowPaid: own?.allowPaid === true };
}

/** Reconstruct elapsed time without the wall clock. At a reboot, keep time up to the last entry
 * and add only the new uptime. This never grants credit for downtime or revives expired charges. */
function history(fd: number, boot: string, time: number) {
  const charges = new Map<string, Charge>();
  const text = readFileSync(fd, 'utf8');
  if (text && !text.endsWith('\n')) throw new Error('Incomplete loop usage');
  let previous = '', base = 0, last = 0;
  for (const line of text.split('\n')) {
    if (!line) continue;
    const row: Charge = JSON.parse(line);
    if (typeof row.id !== 'string' || !row.id || typeof row.boot !== 'string' || !row.boot
      || !count(row.time) || !count(row.turns) || !count(row.tokens)) throw new Error('Invalid loop usage');
    if (row.boot !== previous) { base = last; previous = row.boot; }
    last = Math.max(last, base + row.time);
    charges.set(row.id, { ...row, time: last });
  }
  return { charges, now: Math.max(last, (boot === previous ? base : last) + time) };
}

/** An append-only usage log in the private session directory. No prompts or credentials.
 * All conversations of the folder share it, even after /clear. Settlement replaces a reservation
 * by id. A lost response or a crash leaves the full reservation in place. */
export function loopBudget(dir: string, limits: ReturnType<typeof loopLimits>) {
  const file = join(dir, 'loop.usage');
  let blocked: Limit | undefined, turnLimit: Limit | undefined, tokenLimit: Limit | undefined;
  let turns = 0, tokens = 0;
  async function record(kind: 'turn' | 'native' | 'reserve' | 'settle', amount = 0, id = randomUUID()) {
    try {
      await withLock(file + '.lock', () => {
        const boot = readBootId(), time = Math.floor(uptime());
        if (!boot || !count(time) || !count(amount)) throw new Error('Unknown loop usage');
        const fd = openSync(file, constants.O_CREAT | constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
        try {
          const stat = fstatSync(fd);
          if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || stat.mode & 0o077)
            throw new Error('Unsafe loop usage file');
          const { charges, now } = history(fd, boot, time);
          const turn = kind === 'turn' || kind === 'native';
          const row = { boot, time, id, turns: Number(turn), tokens: amount };
          let hourly = 0, hourlyTokens = 0;
          turns = tokens = 0;
          for (const charge of charges.values()) {
            if (charge.id === id) continue;
            const age = now - charge.time;
            if (age < day) { turns += charge.turns; tokens += charge.tokens; }
            if (age < hour) { hourly += charge.turns; hourlyTokens += charge.tokens; }
          }
          const full = (request = 1): Limit | undefined => {
            if (turn && hourly >= limits.turnsPerHour) return 'turnsPerHour';
            if (turn && turns >= limits.turnsPerDay) return 'turnsPerDay';
            if (kind === 'native') return;
            if (hourlyTokens + request > limits.tokensPerHour) return 'tokensPerHour';
            if (tokens + request > limits.tokensPerDay) return 'tokensPerDay';
          };
          if (kind !== 'settle') {
            blocked = full(amount || 1);
            if (blocked) return;
          }
          writeComplete(fd, JSON.stringify(row) + '\n');
          fsyncSync(fd);
          if (!stat.size) syncDirectory(dir);
          turns += row.turns;
          hourly += row.turns;
          tokens += amount;
          hourlyTokens += amount;
          if (turn) turnLimit = full();
          else tokenLimit = full();
        } finally { closeSync(fd); }
      });
    } catch { blocked = 'storage'; }
  }
  return {
    allowPaid: limits.allowPaid,
    get reason() { return blocked ?? turnLimit ?? tokenLimit; },
    get daily() { return { turns, tokens }; },
    async begin(native: boolean) {
      blocked = turnLimit = tokenLimit = undefined;
      if (!native && !limits.allowPaid) { blocked = 'paid'; return false; }
      await record(native ? 'native' : 'turn');
      return !blocked;
    },
    async reserve(amount: number) {
      if (!limits.allowPaid) { blocked = 'paid'; throw new Error('Loop paused'); }
      const id = randomUUID();
      await record('reserve', amount, id);
      if (blocked) throw new Error('Loop paused');
      return async (used: number | null) => {
        if (!used || !count(used)) blocked = 'usage';
        else {
          await record('settle', used, id);
          if (!blocked && used > amount) blocked = 'overrun';
        }
        if (blocked) throw new Error('Loop paused');
      };
    },
  };
}

export type LoopBudget = ReturnType<typeof loopBudget>;
