import type { Block, Text } from './model.ts';

// Two readings of one answer can begin at two places of it, and name it otherwise. What a person reads in both tells where they meet.
const SPACE = /\s/;
const CALL = '\0';
/** A place is looked for by so many letters, and among so many places. Fewer letters prove nothing: « Let me check » comes often. */
export const HEAD = 64;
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

/** Whether all of this line is in a longer one, for sure. */
export const holds = (longer: string, line: string) => line.length >= HEAD && longer.includes(line);

/** Whether a newer line has come back to the end of this one. */
export function reaches(line: string, newer: string): boolean {
  const met = meeting(line, newer);
  return met !== undefined && met.same === line.length - Math.max(met.at, 0);
}

/** Where a newer line begins in this one, when that is sure. `named`: both bear one name. Fewer letters are then enough, up to the end of this one. */
export function placeOf(line: string, newer: string, named: boolean): number | undefined {
  const met = meeting(line, newer);
  if (!met) return undefined;
  const end = Math.max(met.at, 0) + met.same;
  if (met.same < HEAD && !(named && end === line.length)) return undefined;
  // Words that were shown while they were written can have been taken back: the end of an answer can differ, but not a call of it.
  return met.whole || !line.includes(CALL, end) ? met.at : undefined;
}

/** Where the next letter comes in this text after so many of them, or so many `spaces` before it, if they are there. */
function letterAfter(text: string, letters: number, spaces: number): number {
  let at = 0;
  for (; letters > 0 || SPACE.test(text[at]); at++) if (!SPACE.test(text[at])) letters--;
  return Math.max(text.slice(0, at).trimEnd().length, at - spaces);
}

/** A place in an answer: one of its blocks, and in a text a letter. */
export interface Spot { readonly block: Block; readonly character?: number }

/** The same place in a newer reading of this answer, when that is sure. `named`: both bear one name. */
export function spotIn(newer: readonly Block[], blocks: readonly Block[], { block, character = 0 }: Spot, named: boolean): Spot | undefined {
  if (block.type !== 'text') {
    const same = newer.find(({ key }) => key === block.key);
    return same && { block: same };
  }
  const place = placeOf(lineOf(blocks), lineOf(newer), named);
  if (place === undefined) return undefined;
  const rest = block.text.slice(character);
  let letters = lineOf([...blocks.slice(0, blocks.indexOf(block)), { ...block, text: block.text.slice(0, character) }]).length - place;
  for (const one of letters < 0 ? [] : newer) {
    const { length } = lineOf([one]);
    if (letters < length) return { block: one, ...(one.type === 'text' ? { character: letterAfter(one.text, letters, rest.length - rest.trimStart().length) } : {}) };
    letters -= length;
  }
  return undefined;
}

/** These blocks up to a place of their line, and the text that goes on there. That one brings so many `spaces` itself. */
export function upTo(blocks: readonly Block[], place: number, spaces: number): { readonly kept: Block[]; readonly text?: Text } {
  const kept: Block[] = [];
  for (const block of blocks) {
    const { length } = lineOf([block]);
    if (length <= place) {
      place -= length;
      // Nobody will say any more how a request ended that was asked before this place.
      if (block.type !== 'permission' || block.outcome) kept.push(block);
    } else {
      if (block.type !== 'text') break;
      const text = block.text.slice(0, letterAfter(block.text, place, spaces));
      return { kept: text ? [...kept, { ...block, text }] : kept, text: block };
    }
  }
  return { kept };
}
