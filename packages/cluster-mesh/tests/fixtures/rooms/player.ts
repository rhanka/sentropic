import type { Connection } from '@sentropic/contracts/rooms';

/** What a player needs of its world: the one in memory, or a real one. */
export interface Table { readonly after: (ms: number, run: () => void) => unknown; readonly now: () => number; readonly random: () => number }
export interface Outcome { readonly code: number | undefined; readonly results: readonly string[] }
export interface Player { readonly channel: Connection; outcome: Outcome | undefined; readonly backs: number[]; moves(): string }

/** A device that plays `line` at random (script.ts), as an app would: some rounds in the same room, then it leaves. */
export function player(table: Table, channel: Connection, seat: number, options: { think?: number; rounds?: number; cuts?: number; cut?: () => void } = {}): Player {
  const { think = 40, rounds = 2, cuts = 0, cut = () => undefined } = options;
  let steps: number[] = []; let round = 0; let lostAt: number | undefined; const results: string[] = [];
  const me: Player = { channel, outcome: undefined, backs: [], moves: () => steps.join('') };
  const say = (...bytes: number[]): void => channel.send(Uint8Array.from(bytes));
  const play = (): void => {
    if ((steps.length + round) % 2 !== seat - 1) return;
    const known = steps.length; const of = round;
    table.after(table.random() * think, () => { if (steps.length === known && round === of) say(1, 1 + Math.floor(table.random() * 3), known, of); });
  };
  channel.receive((message) => {
    const [type, a = 0, b = 0] = message;
    if (type === 3) {
      round = a; steps = [...message.subarray(3)];
      if (b === 0) { play(); return; }
      results[round] = `${b}: ${steps.join('')}`; say(5, round); say(round + 1 < rounds ? 6 : 7, round);
    }
    if (type === 2 && a === steps.length + 1) { steps.push(b); play(); }
  });
  channel.onState((state, end) => {
    if (state === 'lost') lostAt ??= table.now();
    if (state === 'open' && lostAt !== undefined) { me.backs.push(table.now() - lostAt); lostAt = undefined; }
    if (state === 'closed') me.outcome = { code: end?.code, results };
  });
  let left = cuts;
  const cutter = (): void => {
    if (me.outcome || left === 0) return;
    if (channel.state === 'open' && table.random() < 0.3) { left -= 1; cut(); }
    table.after(20, cutter);
  };
  table.after(20, cutter);
  return me;
}

/**
 * Both saw the same rounds, and the room closed once nobody needed it: 4000, or 4006 for a device that comes back after that. The
 * second round is missing only if both were cut on the first result: the room then closes at once (section 2 of the design).
 */
export const alike = ([one, two]: readonly [Player, Player]): boolean => {
  const [a, b] = [one.outcome, two.outcome];
  return !!a && !!b && a.results.length >= 1 && a.results.join() === b.results.join()
    && [a, b].every(({ code, results }) => code === 4_006 || (code === 4_000 && results.length === 2));
};
