import type { Block } from './model.ts';

// Two readings of one answer can begin at two places of it, and name it otherwise. What a person reads in both tells where they meet.
const CALL = '\0';
/** A place is looked for by so many letters, and among so many places. Fewer letters prove nothing: « Let me check » comes often. */
const HEAD = 64;
const PLACES = 50;

/**
 * What is read in these blocks, on one line. The spaces are left out, as they change with the place where a reading begins. So is
 * what the agent asked: it can be over meanwhile, and is then not told again. A call stands where it began.
 */
export const lineOf = (blocks: readonly Block[]) => blocks.map((block) => block.type === 'text' ? block.text.replace(/\s+/g, '')
  : block.type === 'tool-call' && block.name ? CALL + block.key + CALL : '').join('');

/** Where the beginning of the other line is in this one. */
function places(line: string, other: string): number[] {
  const head = other.slice(0, HEAD);
  const found: number[] = [];
  for (let at = head ? line.indexOf(head) : -1; at >= 0 && found.length < PLACES; at = line.indexOf(head, at + 1)) found.push(at);
  return found;
}

/**
 * Where a newer line begins in this one: below zero, it begins before. From there on both are the same, for so many letters.
 * `whole`: up to the end of one of them. The last of several places counts, as less leaves the screen.
 */
function meeting(line: string, newer: string) {
  let best: { readonly at: number; readonly same: number; readonly whole: boolean } | undefined;
  for (const at of [...places(newer, line).map((before) => -before), ...places(line, newer)]) {
    const [here, there] = [Math.max(at, 0), Math.max(-at, 0)];
    const most = Math.min(line.length - here, newer.length - there);
    let same = 0;
    while (same < most && line[here + same] === newer[there + same]) same++;
    const whole = same === most;
    if (!best || (whole === best.whole ? same >= best.same : whole)) best = { at, same, whole };
  }
  return best;
}

/** Whether a newer line has come back to the end of this one. */
export function reaches(line: string, newer: string): boolean {
  const met = meeting(line, newer);
  return met !== undefined && met.same === line.length - Math.max(met.at, 0);
}
